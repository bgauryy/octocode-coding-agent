import { onSegmentWritten } from "../archive.ts";
import { createCoalescer } from "../index/coalesce.ts";
import { embedRecallStores } from "../index/startup.ts";

/**
 * Embeds new records soon after they are written, in the background. A segment written (a compaction writes its segment
 * and summary together) requests a pass after `EMBED_DELAY_MS`, so a burst costs one; a finished turn requests one at
 * most every `TURN_INTERVAL_MS` (it picks up the transcript entries). A pass embeds only records without a current vector
 * (`backfill.ts`), runs in the archive-index worker's model, and never runs inside the write or on the query path.
 */
const EMBED_DELAY_MS = 2_000;
const TURN_INTERVAL_MS = 120_000;

const workspaces = new Set<string>();
let lastTurnPass = Number.NEGATIVE_INFINITY;
/**
 * One deferred pass for turns that end inside the interval. Its timer never holds the process open: exiting must not wait
 * up to two minutes, and the session-start backfill embeds whatever a closed session left.
 */
let trailing: ReturnType<typeof setTimeout> | undefined;

const passes = createCoalescer(async (): Promise<void> => {
	for (const cwd of workspaces) await embedRecallStores(cwd);
}, EMBED_DELAY_MS);

/** Names a workspace whose new records the passes embed (each main session names its own). */
export function noteWorkspace(cwd: string): void {
	workspaces.add(cwd);
}

/** Stops periodic turn-end embedding passes for a workspace whose main session shut down. */
export function forgetWorkspace(cwd: string): void {
	workspaces.delete(cwd);
}

/** Asks for a pass soon; `throttled` skips the request when one was made less than `TURN_INTERVAL_MS` ago. */
export function requestEmbedding(throttled = false, now = Date.now()): void {
	if (workspaces.size === 0) return;
	if (throttled) {
		const wait = lastTurnPass + TURN_INTERVAL_MS - now;
		if (wait > 0) {
			trailing ??= setTimeout(() => {
				trailing = undefined;
				requestEmbedding(true);
			}, wait);
			trailing.unref?.();
			return;
		}
		lastTurnPass = now;
	}
	passes.add(undefined);
}

/** Whether a deferred turn pass is waiting. */
export const trailingPassPending = (): boolean => trailing !== undefined;

/** Runs the requested passes now and resolves when none is queued or running; a deferred turn pass runs now too. */
export function flushEmbedding(): Promise<void> {
	if (trailing) {
		clearTimeout(trailing);
		trailing = undefined;
		passes.add(undefined);
	}
	return passes.flush();
}

onSegmentWritten(() => requestEmbedding());
