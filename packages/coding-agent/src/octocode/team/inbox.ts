import type { Message } from "./model.ts";
import type { TeamStore } from "./store.ts";

/**
 * Whole-message delivery with backpressure. A normal batch stays in flight until context acknowledges it;
 * remaining mail stays in SQLite. One control message may pass it: an interrupt, or an idle recipient's
 * waking request. The byte budget never splits a message; a single oversized message travels alone.
 */
const INBOX_BATCH_BYTES = 32 * 1024;
/** Late rows one tick looks for below the watermark; the rest are found on later ticks as these are handed over. */
const LATE_WINDOW = 256;
/** One page per tick, so a long queue of paced peers does not monopolize delivery. */
const WAKE_PAGE = 16;

/** The leading messages that fit the byte budget; the first always fits, so an oversized message travels alone. */
function withinBudget(messages: Iterable<Message>): Message[] {
	const batch: Message[] = [];
	let bytes = 2;
	for (const message of messages) {
		const size = Buffer.byteLength(JSON.stringify(message)) + (batch.length > 0 ? 1 : 0);
		if (batch.length > 0 && bytes + size > INBOX_BATCH_BYTES) break;
		batch.push(message);
		bytes += size;
	}
	return batch;
}

/** A paced batch must wait, but higher priority mail may still pass it. */
export type Handoff = boolean | "paced";
type Send = (batch: Message[], onRejected: () => void) => Handoff;

export class Inbox {
	/** The newest message handed to Octocode: later ticks hand over only newer ones, so none is injected twice. */
	private handed = 0;
	/** Handed to Octocode, not yet seen by the model. */
	private readonly unseen = new Set<number>();
	/**
	 * Rows to hand over by id, below the watermark: a handoff rejected asynchronously (another attempt next tick), or mail
	 * that arrived below it (a forward or relay of an older message), so mail still in flight is not handed over twice.
	 */
	private readonly retry = new Set<number>();
	private urgentWake: number | undefined;
	/** Last paced wake examined. This never advances the ordinary delivery watermark. */
	private wakeCursor = 0;
	private urgentInterrupt: number | undefined;
	/** Seen by the model, not yet recorded (the database was busy): recorded on the next tick. */
	private readonly seenIds = new Set<number>();
	/** The recipient, hand-off point and database stamp at which a read found nothing waiting. */
	private idleAt: string | undefined;
	private generation = 0;
	/** Seen by a model whose agent left before they could be recorded (the database was busy), and the id it left under. */
	private unrecorded: { id: string; ids: number[] } | undefined;

	/** Only newly handed mail needs a context scan; earlier conversation mail is already accounted for. */
	get awaitingContext(): boolean {
		return this.unseen.size > 0;
	}

	get awaitingCount(): number {
		return this.unseen.size;
	}

	/** Whether message `id` was already handed over and awaits model acknowledgement. */
	isUnseen(id: number): boolean {
		return this.unseen.has(id);
	}

	/** Forgets everything (the agent left); with the database, first records what the model saw, if it can. */
	reset(db?: TeamStore, id?: string): void {
		this.generation++;
		const left = this.seenIds.size > 0 && id ? { id, ids: [...this.seenIds] } : undefined;
		try {
			if (db && id) db.quick(() => this.record(db, id));
		} catch {
			// Busy database: the next `deliver` records them under the id the agent left with.
			if (left) this.unrecorded = left;
		}
		this.handed = 0;
		this.unseen.clear();
		this.retry.clear();
		this.wakeCursor = 0;
		this.urgentWake = undefined;
		this.urgentInterrupt = undefined;
		this.seenIds.clear();
		this.idleAt = undefined;
	}

	/** Records what the model saw, then hands the next batch to `send`; a refused batch is offered again next tick. */
	deliver(db: TeamStore, id: string, send: Send, idle = false): void {
		if (this.unrecorded) {
			db.ack(this.unrecorded.id, this.unrecorded.ids);
			this.unrecorded = undefined;
		}
		this.record(db, id);
		// Taken before the reads: a write that lands after it moves the stamp, so the next tick reads.
		const stamp = db.stamp();
		const state = () => `${id}|${this.handed}|${stamp}`;
		if (state() === this.idleAt) return;
		if (this.handed > 0) {
			const known = new Set([...this.unseen, ...this.retry]);
			for (const late of db.waitingThrough(id, this.handed, known, LATE_WINDOW)) this.retry.add(late);
		}
		// A retry does not wait for `unseen`: rejected or late mail is handed over at once, in budgeted batches.
		// Rows beyond the budget stay in `retry` for the next tick.
		if (this.retry.size > 0) {
			const first = Math.min(...this.retry);
			const due = db.pending(id, first - 1).filter((message) => this.retry.has(message.id));
			const batch = withinBudget(due);
			if (batch.length === 0) {
				// The first rejected row is no longer pending. Later failed rows may be beyond the bounded read.
				this.retry.delete(first);
				return;
			}
			for (const message of batch) this.retry.delete(message.id);
			if (this.offer(batch, send) === "paced") this.offerUrgent(db, id, send, idle, this.handed);
			return;
		}
		if (this.unseen.size > 0) return this.offerUrgent(db, id, send, idle, this.handed);
		// A write for someone else should cost only an index probe. Never count the whole backlog here.
		if (!db.hasWaiting(id, this.handed)) {
			this.idleAt = state();
			return;
		}
		const batch = withinBudget(db.pending(id, this.handed));
		if (batch.length === 0) return; // A different process removed the recipient between the reads.
		const before = this.handed;
		this.handed = batch.at(-1)!.id;
		const through = this.handed;
		// Pacing rolled the watermark back. Look beyond the batch so it cannot hide a coordinator or user wake.
		if (this.offer(batch, send, before) === "paced") this.offerUrgent(db, id, send, idle, through);
	}

	private offerUrgent(db: TeamStore, id: string, send: Send, idle: boolean, after: number): void {
		if (this.urgentInterrupt !== undefined) return;
		const cursor = idle ? Math.max(after, this.wakeCursor) : after;
		this.wakeCursor = 0;
		// On a continuation an older, newly forwarded interrupt can precede the cursor.
		const interrupt = cursor > after ? db.pendingUrgent(id, after, false) : undefined;
		const candidates = interrupt ? [interrupt] : db.pendingUrgentList(id, cursor, idle, WAKE_PAGE);
		for (const urgent of candidates) {
			if (this.unseen.has(urgent.id) || this.retry.has(urgent.id)) continue;
			if (this.urgentWake !== undefined && !urgent.interrupt) continue;
			if (urgent.interrupt) this.urgentInterrupt = urgent.id;
			else this.urgentWake = urgent.id;
			const result = this.offer([urgent], send);
			if (result === true) return;
			if (result === "paced" && candidates.length === WAKE_PAGE && urgent === candidates.at(-1)) {
				this.wakeCursor = urgent.id;
			}
		}
	}

	/** A thrown handoff releases the batch just like a refusal. A rejection belongs to this attempt only. */
	private offer(batch: Message[], send: Send, before?: number): Handoff {
		const generation = this.generation;
		// The model may report the batch seen before send returns.
		for (const message of batch) this.unseen.add(message.id);
		let active = true;
		const release = (rejected: boolean) => {
			if (!active || generation !== this.generation) return;
			active = false;
			if (!rejected && before !== undefined) this.handed = before;
			for (const message of batch) {
				if (this.unseen.delete(message.id) && (rejected || message.id <= this.handed)) this.retry.add(message.id);
				if (this.urgentWake === message.id) this.urgentWake = undefined;
				if (this.urgentInterrupt === message.id) this.urgentInterrupt = undefined;
			}
			this.idleAt = undefined;
		};
		let accepted: Handoff = false;
		try {
			accepted = send(batch, () => release(true));
			return accepted;
		} finally {
			if (accepted !== true) release(false);
		}
	}

	/**
	 * The model is being called with these messages in its conversation: record the ones this inbox handed over and has
	 * not recorded yet (the conversation repeats every earlier message on every call). Retried on the next tick when the
	 * database is busy.
	 */
	seen(db: TeamStore, id: string, messages: number[]): void {
		for (const message of messages) {
			if (this.unseen.delete(message)) this.seenIds.add(message);
			if (this.urgentWake === message) this.urgentWake = undefined;
			if (this.urgentInterrupt === message) this.urgentInterrupt = undefined;
		}
		this.record(db, id);
	}

	private record(db: TeamStore, id: string): void {
		if (this.seenIds.size === 0) return;
		db.ack(id, [...this.seenIds]);
		this.seenIds.clear();
	}
}
