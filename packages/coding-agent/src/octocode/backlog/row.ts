import type { Closed, ItemReview, ItemSize } from "@octocodeai/octocode-contracts/backlogs";
import type { ItemRow } from "../../../../db/src/api.ts";

/** A persisted item, including the joined sequence number of its origin. */
export type Row<State extends string> = ItemRow<State>;

/** An item's number as people write it (`B12`); `none` when it has none. */
export const refText = (seq: number | undefined) => (seq === undefined ? "none" : `B${seq}`);

/** The review columns as the item's `review`, absent when no review ran in the current claim. */
function reviewOf<State extends string>(row: Row<State>): ItemReview | undefined {
	if (row.qa_started_at == null && row.qa_round == null) return undefined;
	return {
		...(row.qa_started_at == null ? {} : { startedAt: row.qa_started_at }),
		round: row.qa_round ?? 0,
		...(row.qa_verdict ? { verdict: row.qa_verdict } : {}),
	};
}

function parseClosed(raw: string | null): Closed | undefined {
	if (!raw) return undefined;
	try {
		const parsed: unknown = JSON.parse(raw);
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Closed) : undefined;
	} catch {
		return undefined;
	}
}
/** A stored list (one entry per line) as entries. */
const lines = (text: string): string[] => (text ? text.split("\n") : []);

/** The fields every row has. */
const storedFields = <State extends string>(row: Row<State>) => ({
	rowId: row.id,
	seq: row.seq,
	ref: refText(row.seq),
	title: row.title,
	goal: row.goal,
	body: row.body,
	paths: lines(row.paths),
	why: row.why,
	evidence: lines(row.evidence),
	plan: row.plan,
	state: row.state,
	priority: row.priority,
	...(row.rank == null ? {} : { rank: row.rank }),
	tags: row.tags ? row.tags.split(" ") : [],
	...(row.assignee ? { assignee: row.assignee } : {}),
	createdBy: row.created_by,
	...(row.source_session ? { sourceSession: row.source_session } : {}),
	createdAt: row.created_at,
	updatedAt: row.updated_at,
	...(row.started_at ? { startedAt: row.started_at } : {}),
	...(row.done_at ? { doneAt: row.done_at } : {}),
	...(row.from_seq ? { from: row.from_seq } : {}),
	version: row.version,
	...(row.closed
		? (() => {
				const c = parseClosed(row.closed);
				return c ? { closed: c } : {};
			})()
		: {}),
});

export const toItem = <State extends string>(row: Row<State>) => {
	const review = reviewOf(row);
	return {
		...storedFields(row),
		...(row.size === "quick" ? { size: "quick" as ItemSize } : {}),
		...(review ? { review } : {}),
	};
};
