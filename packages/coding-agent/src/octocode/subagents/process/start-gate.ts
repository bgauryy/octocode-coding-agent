/**
 * How many children may be starting at once. A child is a full Node process whose cold import costs 0.5-0.8 s of CPU:
 * started together they compete for it and all become ready late, while two at a time leave the compile cache the
 * first ones write (`cli/compile-cache.ts`) to the rest.
 */
export const MAX_STARTING_CHILDREN = 2;

/** How long a child may take to report `rpc_ready` before it stops holding a start slot (it keeps running). */
const START_TIMEOUT_MS = 30_000;

interface Waiter {
	grant: () => void;
}

/**
 * Admits at most `limit` starts at a time, first come first served. `acquire` resolves with a release function once a
 * start may go: the caller releases when its child reports ready, exits, fails or times out. A release is safe to call
 * more than once. An aborted wait leaves the queue and rejects.
 */
export class StartGate {
	private starting = 0;
	private readonly waiting: Waiter[] = [];
	private readonly limit: number;

	constructor(limit: number = MAX_STARTING_CHILDREN) {
		this.limit = limit;
	}

	/** A slot at once, or undefined when all are taken or another start waits first. */
	tryAcquire(): (() => void) | undefined {
		return this.waiting.length === 0 && this.starting < this.limit ? this.take() : undefined;
	}

	async acquire(signal?: AbortSignal): Promise<() => void> {
		signal?.throwIfAborted();
		const now = this.tryAcquire();
		if (now) return now;
		await new Promise<void>((resolve, reject) => {
			const waiter: Waiter = {
				grant: () => {
					signal?.removeEventListener("abort", cancel);
					resolve();
				},
			};
			const cancel = () => {
				const index = this.waiting.indexOf(waiter);
				if (index >= 0) this.waiting.splice(index, 1);
				reject(new Error("Subagent cancelled"));
			};
			this.waiting.push(waiter);
			signal?.addEventListener("abort", cancel, { once: true });
		});
		return this.release();
	}

	/** Starts holding a slot; the waiter's grant already counted it. */
	private take(): () => void {
		this.starting += 1;
		return this.release();
	}

	private release(): () => void {
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.starting -= 1;
			this.admit();
		};
	}

	private admit(): void {
		while (this.starting < this.limit) {
			const next = this.waiting.shift();
			if (!next) return;
			this.starting += 1;
			next.grant();
		}
	}
}

/** The one gate of this process's child starts. */
const childStartGate = new StartGate();

/**
 * Runs `start` once a start slot is free (in this turn when one is, so a spawn stays synchronous), handing it a release
 * that also fires after `START_TIMEOUT_MS`; the slot is given back however the run ends.
 */
export function withStartSlot<T>(
	signal: AbortSignal | undefined,
	start: (release: () => void) => Promise<T>,
	gate: StartGate = childStartGate,
): Promise<T> {
	if (signal?.aborted) return Promise.reject(new Error("Subagent cancelled"));
	const run = async (release: () => void): Promise<T> => {
		const timer = setTimeout(release, START_TIMEOUT_MS);
		timer.unref();
		const done = () => {
			clearTimeout(timer);
			release();
		};
		try {
			if (signal?.aborted) throw new Error("Subagent cancelled");
			return await start(done);
		} finally {
			done();
		}
	};
	const free = gate.tryAcquire();
	return free ? run(free) : gate.acquire(signal).then(run);
}
