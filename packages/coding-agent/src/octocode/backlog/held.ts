import type { Backlog } from "./context.ts";
import type { Item } from "./item.ts";
import { isUnderReview } from "./review-marker.ts";

/** The ongoing items this session holds (it is their assignee), except those a QA review runs on: the holder waits on it. */
export function heldOngoingItems(backlog: Pick<Backlog, "store" | "session">, now: number = Date.now()): Item[] {
	return backlog.store
		.list({ states: ["ongoing"], assignees: [backlog.session] })
		.items.filter((item) => !isUnderReview(item, now));
}
