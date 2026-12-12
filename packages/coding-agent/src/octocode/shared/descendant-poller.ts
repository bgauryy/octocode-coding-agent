import { sharedClock } from "@octocodeai/octocode-common/clock";
import { descendantRows } from "./process-descendants.ts";
import { PS_CACHE_MS } from "./ps-snapshot.ts";
import type { ProcessRow } from "./process-table.ts";

/**
 * How often the tree is read: a helper that lives for less is not owned. Just past the shared table's cache window, so
 * each tick is a new sample rather than a repeat of the last one, at about one `ps` a second instead of one per tick.
 */
const DESCENDANT_POLL_MS = PS_CACHE_MS + 100;

/** The pace after `hurry`: a helper forked while the CLI winds down is read before the CLI exits and reparents it. */
const HURRY_POLL_MS = 150;

/** The descendants of one process seen since the poller started. */
export interface DescendantPoller {
	/** One reading now, without stopping; every descendant seen so far. */
	snapshot(): Promise<ProcessRow[]>;
	/**
	 * After the result: the CLI forks its last helpers while it winds down, so readings turn fresh and frequent until
	 * `stop`. Idempotent.
	 */
	hurry(): void;
	/** Stops polling, takes one last reading, and returns every descendant seen, each once. */
	stop(): Promise<ProcessRow[]>;
}

/**
 * Reads `pid`'s descendants every `DESCENDANT_POLL_MS` from the shared process table (no extra `ps`; `snapshot` and
 * `stop` take a fresh read, since they feed a decision) and keeps each by pid and start time, so a helper that
 * reparents after its parent exits is still known, and a pid that a later process reuses is a different entry.
 * One reading runs at a time; a failed reading adds nothing.
 */
export function pollDescendants(pid: number | undefined, intervalMs = DESCENDANT_POLL_MS): DescendantPoller {
	const seen = new Map<string, ProcessRow>();
	let reading: Promise<void> | undefined;
	let stopped = false;
	const readOnce = async (fresh: boolean): Promise<void> => {
		const rows = await descendantRows(pid, false, { fresh }).catch((): ProcessRow[] => []);
		for (const row of rows) seen.set(`${row.pid}:${row.started ?? ""}`, row);
	};
	// Periodic ticks never queue behind a slow scan. Explicit snapshots require a fresh read after the request.
	const read = (fresh: boolean) => {
		const next = (reading ?? Promise.resolve())
			.then(() => readOnce(fresh))
			.finally(() => {
				if (reading === next) reading = undefined;
			});
		reading = next;
		return next;
	};
	void read(false);
	const stopTimer = sharedClock.subscribe(
		() => {
			if (!stopped && !reading) void read(false);
		},
		{ everyMs: intervalMs },
	);
	let stopHurry: (() => void) | undefined;
	const snapshot = async () => {
		await (stopped ? reading : read(true));
		return [...seen.values()];
	};
	return {
		hurry() {
			if (stopped || stopHurry) return;
			stopTimer();
			stopHurry = sharedClock.subscribe(
				() => {
					if (!stopped && !reading) void read(true);
				},
				{ everyMs: HURRY_POLL_MS },
			);
		},
		snapshot,
		stop() {
			if (!stopped) {
				stopped = true;
				stopTimer();
				stopHurry?.();
				void read(true);
			}
			return snapshot();
		},
	};
}
