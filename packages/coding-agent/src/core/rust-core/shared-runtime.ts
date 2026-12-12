import { maxPoolSubagents } from "./pool-limit.ts";
import os from "node:os";
import { envInt } from "@octocodeai/octocode-common/env";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { type NapiPoolHandle, type NapiRoutedFrame, requireRustCoreNapi } from "./napi-bridge.ts";

/** A frame of the runtime's event stream (`PoolEvent`): every frame of a run names its `runId`; `host_cancel` names a call. */
export interface RuntimeFrame {
	readonly type: string;
	readonly runId?: string;
	readonly [field: string]: unknown;
}

/** What owns a run: it receives the run's frames and hears when the runtime goes away under it. */
export interface RuntimeRunOwner {
	frame(frame: RuntimeFrame): void;
	closed(error: Error): void;
}

export interface RuntimeLimits {
	/** How many runs may run at once. */
	readonly maxConcurrency: number;
	/** How many shell commands the runtime's own tools may run at once. */
	readonly shellConcurrency: number;
	/** How many child runs may wait for a permit; the next one is refused as overloaded. Absent: the runtime's default. */
	readonly maxPending?: number;
}

/**
 * The addon's pool, shared by everything that starts runs in one process: the subagent executor and the main session's
 * runner. It owns the handle and its one event stream, and fans each frame out to the owner of its run. The pool starts
 * with the first `ensure` and shuts down when its last user released it; a later `ensure` starts a new one. A runtime
 * that is not the process's own (`processRuntime`) serves one user only.
 */
export class SharedRuntime {
	#limits: () => RuntimeLimits;
	readonly #owners = new Map<string, { owner: RuntimeRunOwner; handle: NapiPoolHandle }>();
	#handle: NapiPoolHandle | undefined;
	#users = 0;

	constructor(limits: () => RuntimeLimits) {
		this.#limits = limits;
	}

	/** Replaces the limits provider before the pool starts; ignored once running. */
	setLimits(limits: () => RuntimeLimits): void {
		if (this.#handle === undefined) this.#limits = limits;
	}

	/** The limits the pool is (or will be) started with. */
	get limits(): RuntimeLimits {
		return this.#limits();
	}

	/** The running pool, or undefined before the first `ensure` and after a shutdown. */
	get handle(): NapiPoolHandle | undefined {
		return this.#handle;
	}

	/** Registers a user of the pool; the returned function releases it (the last release shuts the pool down). */
	acquire(): () => void {
		this.#users += 1;
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.#users -= 1;
			if (this.#users <= 0) this.shutdown();
		};
	}

	/** Starts the pool on first use; throws `RustRuntimeMissingError` when the addon is not built. */
	ensure(): NapiPoolHandle {
		if (this.#handle) return this.#handle;
		const addon = requireRustCoreNapi();
		const { maxConcurrency, shellConcurrency, maxPending } = this.#limits();
		const handle = new addon.NapiPoolHandle(maxConcurrency, shellConcurrency, maxPending);
		this.#handle = handle;
		try {
			if (typeof handle.onEventsRouted === "function") {
				handle.onEventsRouted((frames) => this.#onRoutedFrames(handle, frames));
			} else if (typeof handle.onEvents === "function") {
				handle.onEvents((lines) => this.#onEvents(handle, lines));
			} else {
				handle.onEvent((line) => this.#onEvent(handle, line));
			}
		} catch (error) {
			if (this.#handle === handle) this.shutdown();
			throw error;
		}
		return handle;
	}

	/** Sends every frame of `runId` to `owner` until the returned function releases the run. */
	claim(runId: string, owner: RuntimeRunOwner): () => void {
		const handle = this.#handle;
		if (!handle) throw new Error("Cannot claim a run before starting the Rust agent pool.");
		if (this.#owners.has(runId)) throw new Error(`Rust run ${runId} already has an owner.`);
		const entry = { owner, handle };
		this.#owners.set(runId, entry);
		return () => {
			if (this.#owners.get(runId) === entry) this.#owners.delete(runId);
		};
	}

	/** Sends a command to the pool; false when it is not running or refuses. */
	send(payload: object): boolean {
		if (!this.#handle) return false;
		try {
			return this.#handle.sendCommand(sanitizeJsonSurrogates(JSON.stringify(payload)));
		} catch {
			return false;
		}
	}

	/** Stops the pool; every owner of a run that is still active hears it through `closed`. */
	shutdown(): void {
		const handle = this.#handle;
		if (!handle) return;
		this.#handle = undefined;
		handle.shutdown();
	}

	#onEvents(handle: NapiPoolHandle, lines: string[] | null): void {
		if (lines === null) {
			this.#onEvent(handle, null);
			return;
		}
		for (let i = 0; i < lines.length; i++) {
			this.#onEvent(handle, lines[i]);
		}
	}

	/** Parses a frame only when someone can receive it: a `host_cancel`, or a run this handle has an owner for. */
	#onRoutedFrames(handle: NapiPoolHandle, frames: NapiRoutedFrame[] | null): void {
		if (frames === null) {
			this.#onEvent(handle, null);
			return;
		}
		for (let i = 0; i < frames.length; i++) {
			const { runId, frameType, line } = frames[i];
			if (frameType !== "host_cancel") {
				if (runId === undefined || runId === null) continue;
				if (this.#owners.get(runId)?.handle !== handle) continue;
			}
			this.#onEvent(handle, line);
		}
	}

	#onEvent(handle: NapiPoolHandle, line: string | null): void {
		if (line === null) {
			if (this.#handle === handle) this.#handle = undefined;
			// A replacement pool may already be running when this handle's final callback arrives.
			this.#close(handle, new Error("Rust agent pool shut down."));
			return;
		}
		let frame: RuntimeFrame;
		try {
			frame = JSON.parse(line) as RuntimeFrame;
		} catch (error) {
			// The frame's run cannot be named, so the run may wait for it: say so rather than lose it.
			process.stderr.write(
				`Rust agent pool sent a frame that is not JSON (${errorMessage(error)}): ${line.slice(0, 200)}\n`,
			);
			return;
		}
		try {
			if (frame.type === "host_cancel") {
				// A cancel names a call, not a run: the owner that holds the call ignores the others.
				for (const entry of this.#owners.values()) if (entry.handle === handle) entry.owner.frame(frame);
			} else if (frame.runId !== undefined) {
				const entry = this.#owners.get(frame.runId);
				if (entry?.handle === handle) entry.owner.frame(frame);
			}
		} catch (error) {
			// The owners cannot serve more calls after a callback failure. Cancel native work as well.
			if (this.#handle === handle) this.shutdown();
			this.#close(handle, error instanceof Error ? error : new Error(errorMessage(error)));
		}
	}

	#close(handle: NapiPoolHandle, error: Error): void {
		const owners = new Set<RuntimeRunOwner>();
		for (const [runId, entry] of this.#owners) {
			if (entry.handle !== handle) continue;
			this.#owners.delete(runId);
			owners.add(entry.owner);
		}
		for (const owner of owners) {
			try {
				owner.closed(error);
			} catch (cause) {
				// Each remaining owner still needs to settle its own pending work.
				process.stderr.write(`Rust agent pool owner failed during shutdown: ${errorMessage(cause)}\n`);
			}
		}
	}
}

const MOST_DEFAULT_SHELL_CONCURRENCY = 8;
const MAX_SHELL_CONCURRENCY_CAP = 256;
const MAX_SHELL_CONCURRENCY_ENV = "OCTOCODE_SHELL_CONCURRENCY";
const FOUR_GIB = 4 * 1024 ** 3;

/**
 * Default shell concurrency for a machine: at most 8, one per CPU, and one per 4 GiB of memory (minimum 2 on
 * multi-core machines), so pooled subagents never oversubscribe the host with heavy shell subtrees.
 */
export function machineShellConcurrency(cores: number, totalMemory: number): number {
	if (cores <= 0 || totalMemory <= 0) return 1;
	return Math.min(MOST_DEFAULT_SHELL_CONCURRENCY, Math.max(1, cores), Math.max(2, Math.floor(totalMemory / FOUR_GIB)));
}

let cachedHostShellConcurrency: number | undefined;
const hostShellConcurrency = (): number =>
	(cachedHostShellConcurrency ??= machineShellConcurrency(os.availableParallelism(), os.totalmem()));

/** How many shell commands the Rust runtime's tools may run at once (`1..256`), overridable via `OCTOCODE_SHELL_CONCURRENCY`. */
export function maxShellConcurrency(env: NodeJS.ProcessEnv, fallback: number = hostShellConcurrency()): number {
	const clampedFallback = Math.min(MAX_SHELL_CONCURRENCY_CAP, Math.max(1, fallback));
	const value = envInt(env, MAX_SHELL_CONCURRENCY_ENV, clampedFallback, { max: MAX_SHELL_CONCURRENCY_CAP });
	return value >= 1 ? Math.min(MAX_SHELL_CONCURRENCY_CAP, value) : clampedFallback;
}

/** Default runtime limits when no session override is supplied: honors `OCTOCODE_SHELL_CONCURRENCY` and host CPU/RAM bounds. */
export function defaultRuntimeLimits(
	env: NodeJS.ProcessEnv = process.env,
	cores: number = os.availableParallelism(),
	totalMemory: number = os.totalmem(),
): RuntimeLimits {
	const hostCap = machineShellConcurrency(cores, totalMemory);
	const maxConcurrency = maxPoolSubagents(env);
	return {
		maxConcurrency,
		shellConcurrency: Math.min(maxConcurrency, maxShellConcurrency(env, hostCap)),
	};
}

let processWide: SharedRuntime | undefined;

/**
 * The one runtime of the process: the main session and the subagent executor start their runs in it, so there is one
 * pool, one concurrency limit and one set of caches. `limits` is read when the pool starts and may be updated until then.
 */
export function processRuntime(limits?: () => RuntimeLimits): SharedRuntime {
	if (!processWide) {
		processWide = new SharedRuntime(limits ?? (() => defaultRuntimeLimits()));
	} else if (limits && processWide.handle === undefined) {
		processWide.setLimits(limits);
	}
	return processWide;
}

const isHex4 = (s: string, at: number): boolean => {
	if (at + 4 > s.length) return false;
	for (let i = at; i < at + 4; i++) {
		const c = s.charCodeAt(i);
		const hex = (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102);
		if (!hex) return false;
	}
	return true;
};

/**
 * Replaces lone UTF-16 surrogate `\uD800`–`\uDFFF` JSON escapes with `\ufffd` while leaving valid surrogate pairs and
 * escaped literal `\\u...` sequences untouched. Rust `serde_json` rejects lone surrogates that JS `JSON.stringify` emits.
 */
export function sanitizeJsonSurrogates(json: string): string {
	if (!json.includes("\\u")) return json;
	let out: string | undefined;
	let last = 0;
	let i = 0;
	while (i < json.length) {
		if (json.charCodeAt(i) !== 92 /* \ */) {
			i++;
			continue;
		}
		// Count consecutive backslashes: only an odd run starts an escape sequence.
		let slashes = 1;
		while (i + slashes < json.length && json.charCodeAt(i + slashes) === 92) slashes++;
		const esc = i + slashes - 1;
		if (
			(slashes & 1) === 1 &&
			esc + 5 < json.length &&
			json.charCodeAt(esc + 1) === 117 /* u */ &&
			isHex4(json, esc + 2)
		) {
			const code = Number.parseInt(json.slice(esc + 2, esc + 6), 16);
			if (code >= 0xd800 && code <= 0xdbff) {
				// Valid high surrogate only when immediately followed by a low surrogate `\uDC00`–`\uDFFF`.
				if (
					esc + 11 < json.length &&
					json.charCodeAt(esc + 6) === 92 &&
					json.charCodeAt(esc + 7) === 117 &&
					isHex4(json, esc + 8)
				) {
					const low = Number.parseInt(json.slice(esc + 8, esc + 12), 16);
					if (low >= 0xdc00 && low <= 0xdfff) {
						i = esc + 12;
						continue;
					}
				}
				out = (out ?? "") + json.slice(last, esc) + "\\ufffd";
				last = esc + 6;
				i = esc + 6;
				continue;
			}
			if (code >= 0xdc00 && code <= 0xdfff) {
				out = (out ?? "") + json.slice(last, esc) + "\\ufffd";
				last = esc + 6;
				i = esc + 6;
				continue;
			}
			i = esc + 6;
			continue;
		}
		i += slashes;
	}
	return out === undefined ? json : out + json.slice(last);
}
