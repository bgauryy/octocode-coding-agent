import type { FeatureContext } from "../../core/features/index.ts";
import type { Backlog } from "./context.ts";
import { type Holdings, releaseLocks } from "./done-guard.ts";
import { type Item, parseRef } from "./item.ts";
import { type BackgroundReviews, endsAfterReply, type PreparedReview, reviewWaits } from "./qa-background.ts";
import { dropTrees, recordReported, snapshotReported } from "./qa-baseline.ts";
import type { QaMode, QaReview, QaReviewer } from "./qa-gate.ts";
import { qaDecision, reviewBeforeDone } from "./qa-run.ts";

/** The reviewers a session has: `background` runs the reviews `done` does not wait for; without it `done` waits for each. */
export interface Reviewers {
	review?: QaReviewer;
	background?: BackgroundReviews;
}

/** What a reply says of a done that no review can cover. */
export const NO_REVIEW = "QA: no reviewer in this session";

/** Whether `done` on `item` waits for its review; when no reviewer can start, the answer is immediate and says so. */
export const doneWaits = ({ background }: Reviewers, item: Item, ctx: FeatureContext): boolean =>
	!background || reviewWaits(item, ctx.mode) || !background.ready(ctx);

/** What the QA step gives the write and the reply. */
interface ReviewStep {
	/** The note recorded with the completion, when a review ran, was skipped or is about to start. */
	note?: string;
	/** Why no review runs, for the reply. */
	reason: string;
	/** The review to start once the completion is written. */
	later?: PreparedReview;
}

/** The QA step of `done`, before the write: runs the review, or freezes what one in the background will judge. */
export async function reviewStep(
	backlog: Backlog,
	item: Item,
	completion: unknown,
	mode: QaMode,
	reviewers: Reviewers,
	ctx: FeatureContext,
	signal: AbortSignal | undefined,
	run: { started?: Promise<QaReview | undefined>; reviewing?: () => void },
): Promise<ReviewStep> {
	const { review, background } = reviewers;
	const reason = NO_REVIEW;
	if (!review) return { reason };
	if (background && !doneWaits(reviewers, item, ctx) && qaDecision(item, completion, mode).review) {
		const later = await background.prepare(backlog, item, completion, ctx);
		return { note: later.note, reason, later };
	}
	const reviewed = await reviewBeforeDone(backlog, item, completion, mode, review, ctx, signal, {
		...run,
		// A one-shot run ends before a background rerun could settle: it reruns them here.
		...(background && !endsAfterReply(ctx.mode) ? { rerunOwed: () => background.rerunOwed(backlog, ctx) } : {}),
	});
	return "note" in reviewed ? { note: reviewed.note, reason } : reviewed;
}

/** Keeps an ended item's trees for the review it still owes, else drops them. */
export async function settleTrees({ store }: Backlog, id: string, cwd: string): Promise<void> {
	const item = store.get(id);
	if (item?.state !== "done" || item.closed || item.completions.at(-1)?.qa !== "owed") return dropTrees(cwd, id);
	const reported = await snapshotReported(cwd);
	if (reported) await recordReported(cwd, id, reported);
}

/**
 * Releases what this session reserved for the finished `item` only: a reservation that another item it works on needs,
 * or one a running child serves, stays. Returns the line that says so.
 */
export function freeReservations(
	{ store, actor }: Backlog,
	item: Item,
	holdings: Holdings | undefined,
): string | undefined {
	if (!holdings || item.state !== "done") return undefined;
	const served = [...holdings.children()].flatMap(([, ref]) => {
		const seq = parseRef(ref);
		const other = seq === undefined ? undefined : store.get(`B${seq}`);
		return other && other.ref !== item.ref ? [other] : [];
	});
	return releaseLocks(item, [...store.list({ states: ["ongoing"], assignees: [actor.id] }).items, ...served], holdings);
}
