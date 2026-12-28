import { REVIEW_MARKER_MS } from "@octocodeai/octocode-contracts/backlogs";
import type { Item } from "./item.ts";

export { REVIEW_MARKER_MS } from "@octocodeai/octocode-contracts/backlogs";

/** Whether a review of `item` started and has not ended; a marker a crashed process left behind stops counting. */
export function reviewRunning(item: Pick<Item, "review">, now: number): boolean {
	const started = item.review?.startedAt;
	return started !== undefined && now - started < REVIEW_MARKER_MS;
}

/**
 * Whether `item` waits on its QA review: it is ongoing and a review of it runs. Every code path that
 * releases or reclaims an ongoing item (the stale-claim release, the exit release, the idle monitor) skips such an
 * item: its holder is waiting on the reviewer inside `done`.
 */
export function isUnderReview(item: Pick<Item, "state" | "review">, now: number): boolean {
	return item.state === "ongoing" && reviewRunning(item, now);
}
