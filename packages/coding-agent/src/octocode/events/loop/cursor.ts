import type { EventStore } from "./store.ts";

/** How far the loop has seen and how far it has told the store it delivered. */
export class DeliveryCursor {
	private newest = 0;
	private committed = 0;

	/** An event with this `seq` reached the loop. */
	saw(seq: number): void {
		this.newest = Math.max(this.newest, seq);
	}

	/** A restarted session resumes from the store's offset. */
	restart(offset: number): void {
		this.committed = offset;
	}

	/** Moves the store's offset to `safeOffset(newest)` when that is ahead; a failed save is retried by the next commit. */
	commit(store: EventStore, safeOffset: (newest: number) => number): void | Promise<void> {
		const offset = safeOffset(this.newest);
		if (offset <= this.committed) return;
		const saving = store.commit(offset);
		this.committed = offset;
		return saving?.catch((error: unknown) => {
			if (this.committed === offset) this.committed = 0;
			throw error;
		});
	}
}
