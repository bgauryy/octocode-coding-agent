import { DAY_MS } from "../../shared/util.ts";
import { isRetired } from "../file/candidate-tags.ts";
import type { MemoryStore } from "../store.ts";

/**
 * What a pass may not do alone: a change to a pinned or global note is kept here for `/memory review`. The queue lives
 * in the agent database's `meta` table, one key per repository; an entry leaves when a note it names is gone or retired,
 * after `MAX_AGE_DAYS`, or when the user dismisses the queue.
 */

export interface QueuedChange {
	at: number;
	/** The proposal in one line, for the user. */
	text: string;
	/** Why a pass did not apply it. */
	why: string;
	ids: number[];
}

const MAX_QUEUED = 30;
const MAX_AGE_DAYS = 30;
const key = (store: Pick<MemoryStore, "repoKey">) => `memory_review_queue:${store.repoKey}`;

function read(store: MemoryStore): QueuedChange[] {
	const raw = store.metaRead(key(store));
	if (raw === undefined) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return [];
	}
	if (!Array.isArray(parsed)) return [];
	return parsed.filter(
		(entry): entry is QueuedChange =>
			typeof entry === "object" &&
			entry !== null &&
			typeof (entry as QueuedChange).at === "number" &&
			typeof (entry as QueuedChange).text === "string" &&
			typeof (entry as QueuedChange).why === "string" &&
			Array.isArray((entry as QueuedChange).ids) &&
			(entry as QueuedChange).ids.every((id) => typeof id === "number"),
	);
}

/** The queue as it stands: entries about notes that still exist, are live and are recent. */
export function pendingReviews(store: MemoryStore, now = Date.now()): QueuedChange[] {
	return read(store).filter(
		(entry) =>
			now - entry.at < MAX_AGE_DAYS * DAY_MS &&
			entry.ids.every((id) => {
				const memory = store.get(id);
				return memory !== undefined && !isRetired(memory);
			}),
	);
}

/** Adds `entries` (one per text) to the queue, newest kept past the cap. */
export function queueReviews(store: MemoryStore, entries: readonly QueuedChange[], now = Date.now()): void {
	if (entries.length === 0) return;
	const kept = pendingReviews(store, now).filter((old) => !entries.some((entry) => entry.text === old.text));
	store.metaWrite(key(store), JSON.stringify([...kept, ...entries].slice(-MAX_QUEUED)));
}

export function dismissReviews(store: MemoryStore): void {
	store.metaWrite(key(store), "[]");
}
