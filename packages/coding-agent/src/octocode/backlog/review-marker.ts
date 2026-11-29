import { REVIEW_MARKER_MS } from "@octocodeai/octocode-contracts/backlogs";
import type { Item } from "./item.ts";

export { QA_ROUND_CAP, REVIEW_MARKER_MS } from "@octocodeai/octocode-contracts/backlogs";

/**
 * Whether a QA review runs on `item` now: it is ongoing and carries a fresh review marker. Every code path that
 * releases or reclaims an ongoing item (the stale-claim release, the exit release, the idle monitor) skips such an
 * item: its holder is waiting on the reviewer inside `done`.
 */
export function isUnderReview(item: Pick<Item, "state" | "review">, now: number): boolean {
	const started = item.review?.startedAt;
	return item.state === "ongoing" && started !== undefined && now - started < REVIEW_MARKER_MS;
}
