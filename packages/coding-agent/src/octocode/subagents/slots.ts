import { maxSubagents } from "./concurrency.ts";

/** How long a start must still wait besides a slot (its provider cools down, `rate-gate.ts`); 0: it may start now. */
type Held = () => number;
const notHeld: Held = () => 0;

interface Waiter {
	grant: () => void;
	held: Held;
}

/**
 * Subagent slots under `maxSubagents()`. A call past the limit waits, first come first served, until a run gives its
 * slot back; its signal (Esc, a turn abort) gives up the wait. A slot is granted only to a start that `held` does not
 * hold, so one given back while the first waiter's provider cools down goes to the next waiter instead, and the held
 * one gets a slot when its hold ends: a child never starts straight into the throttle it waited behind.
 */
export class Slots {
	private taken = 0;
	private readonly waiting: Waiter[] = [];
	/** Looks again when the soonest hold of a waiter ends while slots are free. */
	private timer: ReturnType<typeof setTimeout> | undefined;

	private readonly limit: () => number;
	private readonly poolLane: Slots | undefined;

	constructor(limit: () => number = () => maxSubagents(process.env), poolLimit?: () => number) {
		this.limit = limit;
		this.poolLane = poolLimit ? new Slots(poolLimit) : undefined;
	}

	/** Select the pooled slot lane (`poolLimit`, e.g. `64`) when `pooled` is true and configured, else the process slot lane. */
	lane(pooled: boolean): Slots {
		return pooled && this.poolLane ? this.poolLane : this;
	}

	/** The limit of this lane, including overrides, for an immediate resume refusal. */
	get capacity(): number {
		return this.limit();
	}

	/** Takes a free slot without waiting; false when all are in use, a start that may go now already waits, or `held` holds this one. */
	tryTake(held: Held = notHeld): boolean {
		if (this.taken >= this.limit() || this.waiting.some((waiter) => waiter.held() <= 0) || held() > 0) return false;
		this.taken += 1;
		return true;
	}

	/** Takes a slot, waiting while all are in use or `held` holds it; `onWait` hears how many run when the wait begins. */
	async take(signal: AbortSignal | undefined, onWait?: (running: number) => void, held: Held = notHeld): Promise<void> {
		signal?.throwIfAborted();
		if (this.tryTake(held)) return;
		onWait?.(this.taken);
		await new Promise<void>((resolve, reject) => {
			const waiter: Waiter = {
				grant: () => {
					signal?.removeEventListener("abort", cancel);
					resolve();
				},
				held,
			};
			const cancel = () => {
				const index = this.waiting.indexOf(waiter);
				if (index >= 0) this.waiting.splice(index, 1);
				if (!this.waiting.length) {
					clearTimeout(this.timer);
					this.timer = undefined;
				}
				reject(new Error("Cancelled while waiting for a subagent slot."));
			};
			this.waiting.push(waiter);
			// onWait may abort synchronously before the listener is installed.
			if (signal?.aborted) cancel();
			else {
				signal?.addEventListener("abort", cancel, { once: true });
				this.grant();
			}
		});
	}

	give(): void {
		this.taken = Math.max(0, this.taken - 1);
		this.grant();
	}

	/** Hands the free slots to the waiters no hold keeps, in arrival order; a held one is looked at again when its hold ends. */
	private grant(): void {
		clearTimeout(this.timer);
		this.timer = undefined;
		let soonest = Number.POSITIVE_INFINITY;
		for (let index = 0; index < this.waiting.length && this.taken < this.limit();) {
			const heldMs = this.waiting[index].held();
			if (heldMs > 0) {
				soonest = Math.min(soonest, heldMs);
				index += 1;
				continue;
			}
			const [next] = this.waiting.splice(index, 1);
			this.taken += 1;
			next.grant();
		}
		if (soonest === Number.POSITIVE_INFINITY || this.taken >= this.limit()) return;
		this.timer = setTimeout(() => this.grant(), soonest);
		this.timer.unref();
	}
}
