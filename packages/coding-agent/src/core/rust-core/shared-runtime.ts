import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { type NapiPoolHandle, requireRustCoreNapi } from "./napi-bridge.ts";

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
	readonly #limits: () => RuntimeLimits;
	readonly #owners = new Map<string, { owner: RuntimeRunOwner; handle: NapiPoolHandle }>();
	#handle: NapiPoolHandle | undefined;
	#users = 0;

	constructor(limits: () => RuntimeLimits) {
		this.#limits = limits;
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
		handle.onEvent((line) => this.#onEvent(handle, line));
		return handle;
	}

	/** Sends every frame of `runId` to `owner` until the returned function releases the run. */
	claim(runId: string, owner: RuntimeRunOwner): () => void {
		const handle = this.#handle;
		if (!handle) throw new Error("Cannot claim a run before starting the Rust agent pool.");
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
			return this.#handle.sendCommand(JSON.stringify(payload));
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
		for (const owner of owners) owner.closed(error);
	}
}

let processWide: SharedRuntime | undefined;

/**
 * The one runtime of the process: the main session and the subagent executor start their runs in it, so there is one
 * pool, one concurrency limit and one set of caches. `limits` is read when the pool starts; the first caller names it.
 */
export function processRuntime(limits?: () => RuntimeLimits): SharedRuntime {
	processWide ??= new SharedRuntime(limits ?? (() => ({ maxConcurrency: 8, shellConcurrency: 8 })));
	return processWide;
}
