import type { AgentEvent, PayloadEvent } from "../topics.ts";
import type { EventStore } from "./store.ts";
import type { EventEntry } from "./types.ts";

const PAGE = 200;

/** Yielded between pages: the caller gives the event loop a turn before the next page is read. */
export const PAGE_END = Symbol("page end");

/**
 * The events the store holds after `from`, oldest first, a page at a time with `PAGE_END` between pages. It ends at
 * `end()` (the first event published while the replay ran, which the loop queued itself) or once `stopped()`. A
 * synchronous generator: a replay whose first page is its last runs to the end within the call.
 */
export function* unreadEvents(
	store: EventStore,
	from: number,
	end: () => number,
	stopped: () => boolean,
): Generator<AgentEvent | typeof PAGE_END> {
	let cursor = from;
	while (!stopped()) {
		const rows = store.unread(PAGE, cursor);
		for (const stored of rows) {
			if (stored.seq >= end()) return;
			cursor = stored.seq;
			yield stored;
		}
		if (rows.length < PAGE || rows[rows.length - 1].seq >= end()) return;
		yield PAGE_END;
	}
}

/** The queue entry a stored event becomes when a restarted session finds it; `carryOf` rebuilds what its sender attached. */
export function replayedEntry<C>(
	stored: AgentEvent,
	wake: boolean,
	carryOf: (event: PayloadEvent, stored: AgentEvent) => C,
): EventEntry<C> {
	const event = { kind: stored.topic, ...stored.payload } as PayloadEvent;
	return {
		type: "event",
		event,
		source: stored.source,
		wake,
		// What a restart finds is late already: it is never a reason to stop the run that reads it.
		priority: "regular",
		carry: carryOf(event, stored),
	};
}
