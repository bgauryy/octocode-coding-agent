/**
 * The `codemode` executor processes of one session: started on the first script through the sandbox runtime
 * (`executorSandboxLaunch`), kept warm between scripts, and replaced after a failure, a protocol break or
 * `MAX_SCRIPTS_PER_PROCESS` scripts. A script that outlives its deadline by `KILL_GRACE_MS` kills its process group.
 */
import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { getCliInvocation, getPackageDir } from "../../../../config.ts";
import { signalTree } from "../../../../utils/process-tree.ts";
import { executorSandboxLaunch, shellWord } from "../../../permission/sandbox/opt-in.ts";
import {
	CODEMODE_LIMITS,
	EXECUTOR_COMMAND,
	EXECUTOR_WASM_ENV,
	type ExecutorMessage,
	executorMessage,
} from "./protocol.ts";

/** Executor processes one session runs at once; more scripts wait for one to free. */
const MAX_EXECUTORS = 2;
/** An executor idle this long is retired: a session that stopped scripting holds no process. */
const IDLE_MS = 60_000;
/** A process runs at most this many scripts before it is replaced. */
const MAX_SCRIPTS_PER_PROCESS = 50;
/** Past a script's deadline the host waits this long for the executor's own `done`, then kills it. */
const KILL_GRACE_MS = 1_000;
/** Longest wait for a new process's `ready`. */
const START_TIMEOUT_MS = 20_000;

/**
 * Where `quickjs.wasm` is: beside the bundle file (`vendor/`, copied by the build), beside a compiled binary, or in the
 * installed `quickjs-wasi` package when running from source. Undefined when none exists: the tool is then not offered.
 */
export function quickjsWasmPath(): string | undefined {
	const candidates: string[] = [];
	if (!import.meta.url.endsWith(".ts"))
		candidates.push(fileURLToPath(new URL("./vendor/quickjs.wasm", import.meta.url)));
	candidates.push(path.join(path.dirname(process.execPath), "vendor", "quickjs.wasm"));
	try {
		candidates.push(createRequire(import.meta.url).resolve("quickjs-wasi/quickjs.wasm"));
	} catch {
		// Not installed: only the bundle's copy can serve.
	}
	return candidates.find((file) => existsSync(file));
}

const real = (file: string): string => {
	try {
		return realpathSync(file);
	} catch {
		return file;
	}
};

/** The folders the executor reads to start: Node's install, Octocode's own, and the folder holding `quickjs.wasm`. */
function readableFolders(command: string, prefix: readonly string[], wasm: string): string[] {
	const runtime = path.dirname(path.dirname(real(command)));
	const fromSource = prefix.some((arg) => arg.endsWith("source-resolver.ts"));
	// From source the executor loads the monorepo's packages and its hoisted `node_modules`.
	const own = fromSource ? path.resolve(getPackageDir(), "..", "..") : getPackageDir();
	return [...new Set([runtime, real(own), path.dirname(real(wasm))])];
}

/**
 * The executor's whole environment: `PATH`, what the sandbox's launch sets and the module path. Nothing of this
 * process's environment reaches it, so it holds no provider key, token or setting a script could read after an escape.
 */
export function executorEnv(launchEnv: NodeJS.ProcessEnv | undefined, wasm: string): NodeJS.ProcessEnv {
	return {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		...launchEnv,
		[EXECUTOR_WASM_ENV]: wasm,
		NODE_DISABLE_COMPILE_CACHE: "1",
	};
}

export interface CodemodeScript {
	code: string;
	tools: readonly string[];
	timeoutMs: number;
}

export type CallAnswer = { ok: true; value: unknown } | { ok: false; error: string };

export interface CodemodeOutcome {
	ok: boolean;
	value?: unknown;
	error?: string;
	output: string[];
	truncated: boolean;
	calls: number;
	/** Script time inside the executor. */
	ms: number;
	/** Wait for a ready executor before the script started: 0 for a warm one. */
	startMs: number;
}

class Executor {
	scripts = 0;
	dead = false;
	/** Retires this executor if it is still idle when it fires (`CodemodeExecutors.release`). */
	idleTimer: NodeJS.Timeout | undefined;
	private readonly listeners = new Set<(message: ExecutorMessage) => void>();
	readonly ready: Promise<void>;
	private readonly exit: Promise<void>;
	private lastError = "";
	private readonly child: ChildProcessWithoutNullStreams;
	private readonly release: () => void;

	constructor(child: ChildProcessWithoutNullStreams, release: () => void) {
		this.child = child;
		this.release = release;
		// Failed spawns emit error and close without exit. They must free the pool slot too.
		this.exit = new Promise((resolve) => {
			child.once("exit", () => resolve());
			child.once("close", () => resolve());
		});
		// An executor that dies while an answer is on its way must not turn the write into an unhandled EPIPE.
		child.stdin.on("error", () => undefined);
		const lines = createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY });
		lines.on("line", (line) => {
			const message = executorMessage(line);
			if (!message) {
				this.kill("the executor wrote a line that is not part of the protocol");
				return;
			}
			for (const listener of this.listeners) listener(message);
		});
		child.stderr.on("data", (chunk: Buffer) => {
			this.lastError = `${this.lastError}${chunk.toString("utf8")}`.slice(-2_000);
		});
		this.ready = new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.kill("timed out");
				reject(new Error(`the codemode executor did not start in ${START_TIMEOUT_MS} ms`));
			}, START_TIMEOUT_MS);
			const onReady = (message: ExecutorMessage) => {
				if (message.type !== "ready") return;
				clearTimeout(timer);
				this.listeners.delete(onReady);
				resolve();
			};
			this.listeners.add(onReady);
			child.once("exit", (code, signal) => {
				clearTimeout(timer);
				if (!this.dead) this.release();
				this.dead = true;
				reject(new Error(`the codemode executor exited (${signal ?? code}) ${this.stderrTail()}`.trim()));
			});
			child.once("error", (error) => {
				clearTimeout(timer);
				this.kill(error.message);
				reject(error);
			});
		});
		// Handled through `ready` or a script's own wait: an unobserved rejection here is not an error.
		this.ready.catch(() => {});
	}

	stderrTail(): string {
		const tail = this.lastError.trim().split("\n").slice(-3).join(" | ");
		return tail ? `: ${tail}` : "";
	}

	on(listener: (message: ExecutorMessage) => void, stopped: () => void): () => void {
		this.child.once("exit", stopped);
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
			this.child.off("exit", stopped);
		};
	}

	write(message: object): void {
		if (!this.dead) this.child.stdin.write(`${JSON.stringify(message)}\n`);
	}

	exited(): Promise<void> {
		return this.exit;
	}

	/** Kills the executor's process group (the sandbox wrapper and Node under it) and releases its sandbox. */
	kill(reason: string): void {
		if (this.dead) return;
		this.dead = true;
		this.lastError = `${this.lastError}\n${reason}`;
		// Spawned detached, so the wrapper and Node under it share the child's process group.
		signalTree(this.child.pid, "SIGKILL");
		this.release();
	}
}

/** One session's executors. `call` answers a script's `tools.*` and `fs.*` calls. */
export class CodemodeExecutors {
	private readonly idle: Executor[] = [];
	private readonly all = new Set<Executor>();
	/** Scripts waiting for an executor while `MAX_EXECUTORS` are busy, first come first served. */
	private readonly waiting: Array<() => void> = [];
	private starting = 0;
	private closed = false;
	private readonly workspace: string;
	private readonly wasm: string;
	private readonly idleMs: number;

	constructor(workspace: string, wasm: string, options: { idleMs?: number } = {}) {
		this.workspace = workspace;
		this.wasm = wasm;
		this.idleMs = options.idleMs ?? IDLE_MS;
	}

	/** Executor processes alive now. */
	size(): number {
		return this.all.size;
	}

	/** Wakes the first waiting script: an executor became free or a slot opened. */
	private wake(): void {
		this.waiting.shift()?.();
	}

	/** Hands `executor` back after a script: idle for the next one (retired after `idleMs`), or ended. */
	private release(executor: Executor): void {
		if (executor.dead || this.closed || executor.scripts >= MAX_SCRIPTS_PER_PROCESS) executor.kill("retired");
		else {
			this.idle.push(executor);
			executor.idleTimer = setTimeout(() => {
				const at = this.idle.indexOf(executor);
				if (at < 0) return;
				this.idle.splice(at, 1);
				executor.kill("idle");
			}, this.idleMs);
			executor.idleTimer.unref();
		}
		this.wake();
	}

	private async start(): Promise<Executor> {
		const { command, prefix } = getCliInvocation();
		const script = ["exec", ...[command, ...prefix, EXECUTOR_COMMAND].map(shellWord)].join(" ");
		const launch = await executorSandboxLaunch(script, this.workspace, readableFolders(command, prefix, this.wasm));
		if (this.closed) {
			launch.release();
			throw new Error("the session ended");
		}
		let child: ChildProcessWithoutNullStreams;
		try {
			child = spawn(launch.file, launch.args, {
				cwd: path.dirname(this.wasm),
				env: executorEnv(launch.env, this.wasm),
				stdio: ["pipe", "pipe", "pipe"],
				detached: true,
			});
		} catch (error) {
			launch.release();
			throw error;
		}
		const executor = new Executor(child, launch.release);
		this.all.add(executor);
		void executor.exited().then(() => {
			clearTimeout(executor.idleTimer);
			this.all.delete(executor);
			const index = this.idle.indexOf(executor);
			if (index >= 0) this.idle.splice(index, 1);
			this.wake();
		});
		return executor;
	}

	private async acquire(signal?: AbortSignal): Promise<{ executor: Executor; startMs: number }> {
		const asked = performance.now();
		for (;;) {
			if (this.closed) throw new Error("the session ended");
			signal?.throwIfAborted();
			const executor = this.idle.pop();
			if (executor) {
				clearTimeout(executor.idleTimer);
				if (!executor.dead) return { executor, startMs: Math.round(performance.now() - asked) };
				continue;
			}
			if (this.all.size + this.starting < MAX_EXECUTORS) break;
			await new Promise<void>((resolve, reject) => {
				const onAbort = () => {
					const at = this.waiting.indexOf(waiter);
					if (at >= 0) this.waiting.splice(at, 1);
					reject(signal?.reason ?? new Error("the script was cancelled"));
				};
				const waiter = () => {
					signal?.removeEventListener("abort", onAbort);
					resolve();
				};
				this.waiting.push(waiter);
				signal?.addEventListener("abort", onAbort, { once: true });
			});
		}
		this.starting++;
		let executor: Executor;
		try {
			executor = await this.start();
		} finally {
			// A spawned child counts in all while it starts. A failed launch
			// has no child exit to wake the next waiting script.
			this.starting--;
			if (this.all.size + this.starting < MAX_EXECUTORS) this.wake();
		}
		try {
			await executor.ready;
		} catch (error) {
			executor.kill("failed to start");
			throw error;
		}
		if (this.closed) {
			executor.kill("the session ended");
			throw new Error("the session ended");
		}
		return { executor, startMs: Math.round(performance.now() - asked) };
	}

	async run(
		script: CodemodeScript,
		call: (name: string, args: unknown, signal: AbortSignal) => Promise<CallAnswer>,
		signal?: AbortSignal,
	): Promise<CodemodeOutcome> {
		if (this.closed) throw new Error("the session ended");
		signal?.throwIfAborted();
		const { executor, startMs } = await this.acquire(signal);
		// Cancelled while the executor started: the script must not run. The executor is ready for the next one.
		if (signal?.aborted) {
			this.release(executor);
			throw new Error("the script was cancelled before it started");
		}
		executor.scripts++;
		const timeoutMs = Math.min(script.timeoutMs, CODEMODE_LIMITS.maxTimeoutMs);
		try {
			return await new Promise<CodemodeOutcome>((resolve, reject) => {
				let settled = false;
				// Nested calls still running when the script ends are cancelled; their answers are never sent on.
				const calls = new AbortController();
				const end = (outcome: CodemodeOutcome | Error) => {
					if (settled) return;
					settled = true;
					calls.abort();
					clearTimeout(backstop);
					off();
					signal?.removeEventListener("abort", onAbort);
					if (outcome instanceof Error) reject(outcome);
					else resolve(outcome);
				};
				const fail = (reason: string) => {
					executor.kill(reason);
					end(new Error(`${reason}${executor.stderrTail()}`));
				};
				const backstop = setTimeout(
					() =>
						fail(
							`the script did not end ${KILL_GRACE_MS} ms after its ${timeoutMs} ms deadline; its executor was killed`,
						),
					timeoutMs + KILL_GRACE_MS,
				);
				const onAbort = () => fail("the script was cancelled");
				const stopped = () => end(new Error(`the codemode executor stopped${executor.stderrTail()}`));
				const receive = (message: ExecutorMessage) => {
					if (message.type === "call") {
						// Call numbers start again at 0 in the next script: an answer after this one ended must not reach it.
						const answer = (result: CallAnswer) => {
							if (!settled) executor.write({ type: "result", call: message.call, ...result });
						};
						const respond = async () => answer(await call(message.name, message.args, calls.signal));
						void respond().catch((error: unknown) => answer({ ok: false, error: errorMessage(error) }));
						return;
					}
					if (message.type === "done") {
						const { type: _type, ...rest } = message;
						end({ ...rest, startMs });
					}
				};
				const off = executor.on(receive, stopped);
				signal?.addEventListener("abort", onAbort, { once: true });
				if (signal?.aborted) return onAbort();
				if (executor.dead) return stopped();
				executor.write({ type: "run", code: script.code, tools: script.tools, timeoutMs });
			});
		} finally {
			this.release(executor);
		}
	}

	/** Ends every executor; later scripts are refused. */
	close(): void {
		this.closed = true;
		for (const executor of this.idle) clearTimeout(executor.idleTimer);
		this.idle.length = 0;
		for (const executor of this.all) executor.kill("the session ended");
		while (this.waiting.length > 0) this.wake();
	}
}
