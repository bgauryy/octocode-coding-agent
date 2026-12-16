import { type ChildProcess, fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { recordRecovered } from "../../../core/crash-log.ts";
import { abortable, type EmbedKind } from "./embedder.ts";
import { modelCacheDir } from "./models.ts";

/**
 * The local embedding model runs in a child process of its own. onnxruntime-node is native code: when it fails with a
 * C++ exception inside a call (a bad input, an out-of-memory run) the whole process aborts, and no JavaScript `catch`
 * can stop that, a worker thread included. In a child, the abort ends the child: the requests it held fail (recall
 * falls back to words), one `recovered` record goes to the crash log, and the host goes on.
 *
 * The child starts at the first request, is restarted after a crash only once a backoff has passed, and is given up on
 * for the session after `MAX_CRASHES`. A child that does not answer within `timeoutMs` is hung: it is killed and counts
 * as a crash, so every request it held fails and recall uses words. It ends when idle, on `stop`, with the host, and when the host's channel closes.
 */

export const MAX_CRASHES = 3;
const MAX_PENDING = 32;
const BACKOFF_MS = 1_000;
const BACKOFF_CAP_MS = 60_000;
const IDLE_MS = 60_000;
/** One request's budget, a first model load included; a child that holds it longer is hung and is replaced. */
const REQUEST_TIMEOUT_MS = 120_000;

/** What the host needs of a child; a `ChildProcess` is one. */
export interface EmbedChild {
	send(message: unknown): boolean;
	kill(signal?: NodeJS.Signals): boolean;
	on(event: "message", listener: (message: unknown) => void): unknown;
	on(event: "exit", listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
	on(event: "error", listener: (error: Error) => void): unknown;
	unref(): void;
	readonly channel?: { ref(): void; unref(): void } | null;
	readonly connected: boolean;
}

export interface EmbedProcessOptions {
	spawn?: () => EmbedChild;
	now?: () => number;
	idleMs?: number;
	/** How long one request may wait for its reply before the child is killed as hung. */
	timeoutMs?: number;
	/** Where a crash is recorded; the crash log's `recovered` record by default. */
	record?: (message: string) => void;
}

interface QueuedRequest {
	id: number;
	embed: { model: string; cacheDir: string; texts: string[]; kind: EmbedKind };
	resolve(vectors: Float32Array[]): void;
	reject(error: Error): void;
	aborted: boolean;
}

interface InFlight extends QueuedRequest {
	timer: NodeJS.Timeout;
}

type Reply = { id: number; ok: boolean; vectors?: Float32Array[]; error?: string };

/** The child's program is `worker-entry` run as a process (it serves the index as a worker thread, the model as a process). */
const spawnChild = (): ChildProcess => {
	// The Node bundle ships the worker beside itself (`index/client.ts`).
	const entry = import.meta.url.endsWith(".ts") ? "../index/worker-entry.ts" : "./archive-index-worker.js";
	return fork(fileURLToPath(new URL(entry, import.meta.url)), [], {
		serialization: "advanced",
		execArgv: process.execArgv,
		stdio: ["ignore", "ignore", "ignore", "ipc"],
	});
};

const recordCrash = (message: string): void => {
	recordRecovered({ boundary: "embedding process", message, stack: null, cwd: process.cwd() });
};

export class EmbedProcess {
	private readonly options: Required<Omit<EmbedProcessOptions, "spawn">> & Pick<EmbedProcessOptions, "spawn">;
	private child: EmbedChild | undefined;
	private inFlight: InFlight | undefined;
	private readonly queue: QueuedRequest[] = [];
	private nextId = 1;
	private crashes = 0;
	private retryAt = 0;
	private idle: NodeJS.Timeout | undefined;
	private stopped = false;
	private readonly onHostExit = (): void => {
		this.stop();
	};

	constructor(options: EmbedProcessOptions = {}) {
		this.options = {
			now: Date.now,
			idleMs: IDLE_MS,
			timeoutMs: REQUEST_TIMEOUT_MS,
			record: recordCrash,
			...options,
		};
	}

	/** Whether repeated crashes ended embedding for this session. */
	get disabled(): boolean {
		return this.crashes >= MAX_CRASHES;
	}

	embed(
		model: string,
		cacheDir: string,
		texts: readonly string[],
		kind: EmbedKind,
		signal?: AbortSignal,
	): Promise<Float32Array[]> {
		if (signal?.aborted) return Promise.reject(signal.reason);
		if (this.stopped) return Promise.reject(new Error("The embedding process was stopped."));
		if (this.disabled) {
			return Promise.reject(new Error(`Embedding is off for this session: its process crashed ${this.crashes} times.`));
		}
		if (this.options.now() < this.retryAt) {
			return Promise.reject(new Error("The embedding process crashed and is restarting; recall uses words for now."));
		}
		const total = (this.inFlight ? 1 : 0) + this.queue.length;
		if (total >= MAX_PENDING) return Promise.reject(new Error("The embedding queue is full."));
		if (!this.child) {
			try {
				this.start();
			} catch (error) {
				return Promise.reject(new Error(`The embedding process could not start: ${errorMessage(error)}`));
			}
		}
		const id = this.nextId++;
		clearTimeout(this.idle);
		return abortable(
			new Promise<Float32Array[]>((resolve, reject) => {
				this.queue.push({
					id,
					embed: { model, cacheDir, texts: [...texts], kind },
					resolve,
					reject,
					aborted: false,
				});
				this.dispatch();
			}),
			signal,
		).catch((error: unknown) => {
			this.cancel(id);
			throw error;
		});
	}

	/** Ends the child and fails what it held; the process may start again at the next request unless `final`. */
	stop(final = true): void {
		this.stopped = final;
		clearTimeout(this.idle);
		const child = this.forgetChild();
		this.settleAll(new Error("The embedding process was stopped."));
		child?.kill("SIGKILL");
	}

	private start(): EmbedChild {
		const child = (this.options.spawn ?? spawnChild)();
		this.child = child;
		process.on("exit", this.onHostExit);
		child.on("message", (message) => this.reply(message as Reply));
		child.on("error", (error) => this.ended(child, `the embedding process failed: ${error.message}`));
		child.on("exit", (code, signal) =>
			this.ended(child, `the embedding process ended (${signal ? `signal ${signal}` : `exit code ${code}`})`),
		);
		// Never keeps an idle host alive, and dies with the host (`onHostExit` or channel close in `worker-entry.ts`).
		this.syncRef();
		return child;
	}

	private dispatch(): void {
		while (!this.inFlight && this.queue.length > 0) {
			const next = this.queue.shift();
			if (!next || next.aborted) continue;
			let child: EmbedChild;
			try {
				child = this.child ?? this.start();
			} catch (error) {
				const failure = new Error(`The embedding process could not start: ${errorMessage(error)}`);
				next.reject(failure);
				this.settleAll(failure);
				return;
			}
			const timer = setTimeout(() => this.hung(child), this.options.timeoutMs);
			timer.unref();
			this.inFlight = { ...next, timer };
			this.syncRef();
			try {
				child.send({ id: next.id, embed: next.embed });
			} catch (error) {
				clearTimeout(timer);
				this.inFlight = undefined;
				next.reject(new Error(`The embedding process did not take the request: ${errorMessage(error)}`));
			}
		}
		this.syncRef();
		this.scheduleIdle();
	}

	private reply(message: Reply): void {
		if (this.inFlight?.id !== message.id) return;
		const current = this.inFlight;
		clearTimeout(current.timer);
		this.inFlight = undefined;
		if (message.ok) {
			this.crashes = 0;
			this.retryAt = 0;
			if (!current.aborted) current.resolve(message.vectors ?? []);
		} else if (!current.aborted) {
			current.reject(new Error(message.error ?? "The embedding failed."));
		}
		this.dispatch();
	}

	/** The child is gone. With requests in flight, or never asked to stop, that is a crash: recorded once, backed off. */
	private ended(child: EmbedChild, reason: string): void {
		if (this.child !== child) return;
		this.forgetChild();
		clearTimeout(this.idle);
		if (!this.inFlight && this.queue.length === 0 && this.stopped) return;
		this.crashes++;
		this.retryAt = this.options.now() + Math.min(BACKOFF_CAP_MS, BACKOFF_MS * 2 ** (this.crashes - 1));
		const held = (this.inFlight && !this.inFlight.aborted ? 1 : 0) + this.queue.filter((item) => !item.aborted).length;
		this.settleAll(new Error(`${reason[0]?.toUpperCase()}${reason.slice(1)} while embedding; recall uses words.`));
		try {
			this.options.record(
				`${reason}; ${held} request(s) failed${this.disabled ? "; embedding is off for this session" : ""}`,
			);
		} catch {
			// The log is best effort; the host goes on.
		}
	}

	/** A request got no reply in time: the child is hung. Kill it; the held requests fail and the backoff applies. */
	private hung(child: EmbedChild): void {
		if (this.child !== child) return;
		child.kill("SIGKILL");
		this.ended(child, `the embedding process did not answer within ${this.options.timeoutMs} ms`);
	}

	private cancel(id: number): void {
		if (this.inFlight?.id === id) {
			this.inFlight.aborted = true;
			this.syncRef();
			return;
		}
		const index = this.queue.findIndex((item) => item.id === id);
		if (index === -1) return;
		this.queue.splice(index, 1);
		this.syncRef();
		this.scheduleIdle();
	}

	private settleAll(error: Error): void {
		if (this.inFlight) {
			clearTimeout(this.inFlight.timer);
			if (!this.inFlight.aborted) this.inFlight.reject(error);
			this.inFlight = undefined;
		}
		const queued = this.queue.splice(0);
		for (const item of queued) {
			if (!item.aborted) item.reject(error);
		}
		this.syncRef();
	}

	private forgetChild(): EmbedChild | undefined {
		const child = this.child;
		this.child = undefined;
		process.off("exit", this.onHostExit);
		return child;
	}

	private syncRef(): void {
		const child = this.child;
		if (!child) return;
		child.unref();
		const waiting = Boolean(this.inFlight && !this.inFlight.aborted) || this.queue.some((item) => !item.aborted);
		if (waiting) child.channel?.ref();
		else child.channel?.unref();
	}

	private scheduleIdle(): void {
		clearTimeout(this.idle);
		if (this.inFlight || this.queue.length > 0 || !this.child) return;
		this.idle = setTimeout(() => {
			if (!this.child || this.inFlight || this.queue.length > 0) return;
			// A planned end, not a crash: forget the child before it exits.
			const child = this.forgetChild();
			child?.kill("SIGKILL");
		}, this.options.idleMs);
		this.idle.unref();
	}
}

let shared: EmbedProcess | undefined;

/** Embeds `texts` in the session's embedding process; rejects when it cannot (recall then uses words). */
export function embedInProcess(
	model: string,
	texts: readonly string[],
	kind: EmbedKind,
	options: { signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {},
): Promise<Float32Array[]> {
	if (!shared) {
		shared = new EmbedProcess();
		// A host that exits kills the child: no orphan (a host killed outright closes the channel, which ends it too).
		process.once("exit", () => shared?.stop());
	}
	return shared.embed(model, modelCacheDir(options.env ?? process.env), texts, kind, options.signal);
}
