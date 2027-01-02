/**
 * The `codemode` executor: the child process (`octocode __codemode-executor`) that runs model-written scripts in QuickJS
 * compiled to WebAssembly. It starts inside the operating system's sandbox (`executor-sandbox.ts`: no writes, no network, no home folder, no
 * workspace) and with only `PATH` and the module path in its environment, so neither an escape from Wasm nor a side
 * channel finds a secret here.
 *
 * Each script gets a fresh VM from the compiled module, so nothing a script leaves behind reaches the next. Inside it the
 * only capabilities are host functions that send a `call` line to the host and wait for its `result`: `tools.<name>`,
 * which the host runs through `ctx.executeTool` with the session's permissions, and `fs.*`, which the host answers from
 * the workspace after its read checks. Scripts are evaluated as async scripts, not modules: in module mode QuickJS drops
 * an interrupt or out-of-memory error raised before the first `await` and the result never settles.
 */
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { EvalFlags, type JSValueHandle, QuickJS } from "quickjs-wasi";
import { CODEMODE_LIMITS, EXECUTOR_WASM_ENV, type ExecutorMessage, type HostMessage, hostMessage } from "./protocol.ts";
import { capWasmMemory, WASM_PAGE_BYTES } from "./wasm-memory-cap.ts";

/**
 * Runs before each script: binds the host functions into `tools`, `fs`, `print` and `console`, then removes the raw
 * bindings, so a script reaches the host only through these frozen wrappers.
 */
const PRELUDE = `(() => {
	const emit = globalThis.__emit, call = globalThis.__call, names = JSON.parse(globalThis.__tools);
	delete globalThis.__emit; delete globalThis.__call; delete globalThis.__tools;
	const show = (value) => {
		if (typeof value === "string") return value;
		if (value === undefined) return "undefined";
		try { const text = JSON.stringify(value, null, 2); return text === undefined ? String(value) : text; }
		catch { return String(value); }
	};
	const print = (...values) => emit(values.map(show).join(" "));
	const request = (name, args) => call(name, JSON.stringify(args === undefined ? {} : args));
	const tools = {};
	for (const name of names) tools[name] = (args) => request(name, args);
	// An unknown name fails with the likely tool and the full list, not a bare "not a function".
	const guarded = new Proxy(Object.freeze(tools), {
		get(target, key) {
			if (typeof key !== "string" || key in target || key === "then") return target[key];
			const lower = key.toLowerCase();
			const near = names.filter((name) => name.toLowerCase().split("__").pop() === lower || name.toLowerCase().includes(lower));
			return () => {
				throw new Error("tools." + key + " does not exist" + (near.length ? "; did you mean tools." + near[0] + "?" : "") + " Callable: " + names.join(", "));
			};
		},
	});
	// An MCP tool answers {content:[{text}]}: json() unwraps it to the parsed JSON, or the text when it is not JSON.
	const json = (result) => {
		const text = typeof result === "string" ? result
			: Array.isArray(result?.content) ? result.content.map((block) => block?.text ?? "").join("\\n") : undefined;
		if (text === undefined) return result;
		try { return JSON.parse(text); } catch { return text; }
	};
	// Calls a paged tool, then follows its next.input.cursor up to max pages; returns the parsed pages.
	const paged = async (name, args = {}, max = 10) => {
		const pages = [];
		let next = args;
		for (let i = 0; i < max && next; i++) {
			const page = json(await guarded[name](next));
			pages.push(page);
			const cursor = page?.next?.input?.cursor;
			next = cursor ? { cursor } : undefined;
		}
		return pages;
	};
	const fs = Object.freeze({
		read: (path) => request("fs.read", { path: String(path) }),
		readJson: async (path) => JSON.parse(await request("fs.read", { path: String(path) })),
		list: (path = ".") => request("fs.list", { path: String(path) }),
		exists: (path) => request("fs.exists", { path: String(path) }),
	});
	Object.defineProperties(globalThis, {
		tools: { value: guarded },
		json: { value: json },
		paged: { value: paged },
		describe: { value: (name) => request("meta.describe", { name: String(name) }) },
		search: { value: (query) => request("meta.search", { query: String(query) }) },
		blocks: { value: () => request("meta.blocks", {}) },
		ALL_TOOLS: { value: Object.freeze([...names]) },
		fs: { value: fs },
		print: { value: print },
		console: { value: Object.freeze({ log: print, info: print, warn: print, error: print, debug: print }) },
	});
})();`;

type Send = (message: ExecutorMessage) => void;
type Result = Extract<HostMessage, { type: "result" }>;

/** A WASI `fd_write` that keeps nothing: QuickJS's own diagnostics must not reach the protocol on stdout. */
function discardWrites(memory: WebAssembly.Memory) {
	return {
		fd_write(_fd: number, iovs: number, count: number, written: number): number {
			const view = new DataView(memory.buffer);
			let total = 0;
			for (let index = 0; index < count; index++) total += view.getUint32(iovs + index * 8 + 4, true);
			view.setUint32(written, total, true);
			return 0;
		},
	};
}

function errorText(vm: QuickJS, handle: JSValueHandle): string {
	try {
		const value: unknown = vm.dump(handle);
		if (value instanceof Error) return [`${value.name}: ${value.message}`, value.stack ?? ""].join("\n").trim();
		if (value && typeof value === "object" && "message" in value) {
			const { name, message, stack } = value as { name?: unknown; message?: unknown; stack?: unknown };
			const label = typeof name === "string" ? name : "Error";
			return [
				`${label}: ${typeof message === "string" ? message : JSON.stringify(message)}`,
				typeof stack === "string" ? stack : "",
			]
				.join("\n")
				.trim();
		}
		return String(value);
	} catch {
		return handle.toString();
	}
}

/** One script in its own VM; `settle` delivers the host's results, `finish` sends `done` once and frees the VM. */
class Run {
	private readonly started = performance.now();
	private readonly deadline: number;
	private readonly output: string[] = [];
	private outputChars = 0;
	private truncated = false;
	private calls = 0;
	private finished = false;
	private readonly pending = new Map<number, (result: Result) => void>();
	private timer: NodeJS.Timeout | undefined;
	private readonly vm: QuickJS;
	private readonly send: Send;
	private readonly onEnd: () => void;

	constructor(vm: QuickJS, send: Send, onEnd: () => void, timeoutMs: number) {
		this.vm = vm;
		this.send = send;
		this.onEnd = onEnd;
		this.deadline = this.started + timeoutMs;
	}

	expired = (): boolean => performance.now() > this.deadline;

	start(code: string, tools: readonly string[]): void {
		const { vm } = this;
		// A script that waits on a call past its deadline runs no bytecode for the interrupt handler to stop.
		this.timer = setTimeout(
			() =>
				this.finish({
					ok: false,
					error: `timed out after ${Math.round(performance.now() - this.started)} ms, nested calls included; pass a larger timeout_ms (at most ${CODEMODE_LIMITS.maxTimeoutMs}), or run a long command with bash and its own timeout`,
				}),
			Math.max(0, this.deadline - performance.now()),
		);
		const emit = vm.newFunction("__emit", (text) => {
			this.emit(text?.toString() ?? "");
			return vm.undefined;
		});
		const call = vm.newFunction("__call", (name, args) => this.call(name?.toString() ?? "", args?.toString() ?? "{}"));
		const names = vm.newString(JSON.stringify(tools));
		vm.setProp(vm.global, "__emit", emit);
		vm.setProp(vm.global, "__call", call);
		vm.setProp(vm.global, "__tools", names);
		for (const handle of [emit, call, names]) handle.dispose();
		let promise: JSValueHandle;
		try {
			vm.evalCode(PRELUDE, "codemode-prelude.js").dispose();
			// On the first line, so the script's own line numbers stay right in stack traces.
			promise = vm.evalCode(`await (async () => {${code}\n})()`, "codemode.js", EvalFlags.ASYNC);
		} catch (error) {
			this.finish({ ok: false, error: engineError(error) });
			return;
		}
		this.pump();
		void vm.resolvePromise(promise).then(
			(settled) => {
				if ("error" in settled) {
					const text = errorText(vm, settled.error);
					settled.error.dispose();
					this.finish({ ok: false, error: text });
					return;
				}
				const completion = settled.value.consume<unknown>((handle) => vm.dump(handle));
				const value =
					completion && typeof completion === "object" && "value" in completion ? completion.value : completion;
				this.finish({ ok: true, value });
			},
			(error: unknown) => this.finish({ ok: false, error: engineError(error) }),
		);
	}

	settle(result: Result): void {
		const resolve = this.pending.get(result.call);
		if (!resolve) return;
		this.pending.delete(result.call);
		resolve(result);
	}

	private emit(text: string): void {
		if (this.truncated) return;
		if (this.outputChars + text.length > CODEMODE_LIMITS.maxOutputChars) {
			this.truncated = true;
			return;
		}
		this.outputChars += text.length;
		this.output.push(text);
	}

	private call(name: string, argsJson: string): JSValueHandle {
		const { vm } = this;
		const deferred = vm.newPromise();
		if (this.calls >= CODEMODE_LIMITS.maxCalls) {
			deferred.reject(vm.newError(new Error(`a script makes at most ${CODEMODE_LIMITS.maxCalls} calls`)));
			return deferred.handle;
		}
		let args: unknown;
		try {
			args = JSON.parse(argsJson);
		} catch {
			deferred.reject(vm.newError(new Error(`${name}: arguments must be JSON values`)));
			return deferred.handle;
		}
		const id = this.calls++;
		this.pending.set(id, (result) => {
			if (this.finished) return;
			try {
				if (result.ok) deferred.resolve(vm.hostToHandle(result.value));
				else deferred.reject(vm.newError(new Error(result.error)));
			} catch (error) {
				this.finish({ ok: false, error: engineError(error) });
				return;
			}
			this.pump();
		});
		this.send({ type: "call", call: id, name, args });
		return deferred.handle;
	}

	/** Runs the script's queued jobs; an interrupt or out-of-memory error here ends the script. */
	private pump(): void {
		if (this.finished) return;
		try {
			this.vm.executePendingJobs();
		} catch (error) {
			this.finish({ ok: false, error: engineError(error) });
		}
	}

	finish(result: { ok: true; value: unknown } | { ok: false; error: string }): void {
		if (this.finished) return;
		this.finished = true;
		clearTimeout(this.timer);
		this.pending.clear();
		let value = result.ok ? result.value : undefined;
		try {
			// Only JSON reaches the host: a value that does not serialize is shown as its string.
			if (value !== undefined) JSON.stringify(value);
		} catch {
			value = String(value);
		}
		this.send({
			type: "done",
			ok: result.ok,
			...(value !== undefined ? { value } : {}),
			...(result.ok ? {} : { error: result.error }),
			output: this.output,
			truncated: this.truncated,
			calls: this.calls,
			ms: Math.round(performance.now() - this.started),
		});
		try {
			this.vm.dispose();
		} catch {
			// A VM the engine already terminated has nothing left to free.
		}
		this.onEnd();
	}
}

function engineError(error: unknown): string {
	const message = errorMessage(error);
	return message === "interrupted"
		? `interrupted: the script ran past its deadline; pass a larger timeout_ms (at most ${CODEMODE_LIMITS.maxTimeoutMs})`
		: message;
}

/** The executor's main loop: compile the capped module once, then run one script at a time until stdin closes. */
export async function runCodemodeExecutor(): Promise<void> {
	const file = process.env[EXECUTOR_WASM_ENV];
	if (!file) throw new Error(`${EXECUTOR_WASM_ENV} names no quickjs.wasm`);
	const module = await WebAssembly.compile(
		capWasmMemory(readFileSync(file), Math.floor(CODEMODE_LIMITS.wasmMaxBytes / WASM_PAGE_BYTES)) as BufferSource,
	);
	const send: Send = (message) => {
		process.stdout.write(`${JSON.stringify(message)}\n`);
	};
	let current: Run | undefined;
	// Set from the `run` line until its `done`: the host sends one script at a time, and a second is a protocol break.
	let busy = false;
	const lines = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
	lines.on("line", (line) => {
		const message = hostMessage(line);
		// The host writes only well-formed lines: anything else means it is not the host, so stop.
		if (!message) process.exit(2);
		if (message.type === "result") {
			current?.settle(message);
			return;
		}
		if (busy) process.exit(2);
		busy = true;
		const timeoutMs = Math.min(message.timeoutMs, CODEMODE_LIMITS.maxTimeoutMs);
		let run: Run | undefined;
		const ended = () => {
			current = undefined;
			busy = false;
		};
		void QuickJS.create({
			wasm: module,
			memoryLimit: CODEMODE_LIMITS.heapBytes,
			interruptHandler: () => run?.expired() ?? false,
			wasi: discardWrites,
		}).then(
			(vm) => {
				run = new Run(vm, send, ended, timeoutMs);
				current = run;
				run.start(message.code, message.tools);
			},
			(error: unknown) => {
				ended();
				send({
					type: "done",
					ok: false,
					error: `the engine did not start: ${engineError(error)}`,
					output: [],
					truncated: false,
					calls: 0,
					ms: 0,
				});
			},
		);
	});
	lines.on("close", () => process.exit(0));
	send({ type: "ready" });
}
