import { raceWithAbortSignal } from "@octocodeai/octocode-common/abort";
import { backlog as backlogQueries } from "../../../../db/src/api.ts";
import type { FeatureContext } from "../../core/features/index.ts";
import { harnessSource } from "../events/source.ts";
import type { Backlog } from "./context.ts";
import type { Item } from "./item.ts";
import { dropTrees, readTrees } from "./qa-baseline.ts";
import { applyReview, type QaReview, type QaReviewer } from "./qa-gate.ts";
import { qaRequest } from "./qa-request.ts";
import { reviewRunning } from "./review-marker.ts";
import { oneWrite } from "./tool-support.ts";

/** The topic a review owed because no reviewer could start is recorded under. */
const UNAVAILABLE_TOPIC = "qa.unavailable";
/** How many owed reviews one successful reviewer start works through; the rest wait for the next start, so a `done` stays quick. */
const OWED_PER_START = 5;

/** Records that `item` completed with its review owed, for hooks and the web view (one row per item version). */
export function recordUnavailable(backlog: Backlog, item: Item, cause: string, signal?: AbortSignal): Promise<void> {
	const at = Date.now();
	const source = harnessSource("backlog");
	return backlog.store.recordEvent(
		{
			at,
			topic: UNAVAILABLE_TOPIC,
			key: `qa-unavailable:${item.ref}`,
			source: JSON.stringify(source),
			payload: JSON.stringify({ item: item.ref, cause }),
			digest: `QA owed on ${item.ref}: ${cause}`,
			dedupeKey: `${UNAVAILABLE_TOPIC}:${item.ref}:${item.version}`,
		},
		signal,
	);
}

/** What a review found wrong with an item that is already done, for the session that ran it. */
export interface QaFinding {
	ref: string;
	title: string;
	verdict: string;
	/** The verdict and its findings, as the item's note has them. */
	note: string;
	/** The item version the review judged. */
	version: number;
	/** Whether the note is on the item: false when the item changed during the review. */
	recorded: boolean;
}

/** A settled owed review: the line a `done` reply shows, and its finding when it is not Ready. */
interface SettledReview {
	line: string;
	finding?: QaFinding;
}

/**
 * Records the outcome of a review on the done item it judged (`reviewed`, as it was read then) and drops the trees kept
 * for it. An item reopened, redone, or given another title or goal meanwhile is left as it is: the finding then only
 * reaches the session.
 */
export async function settleReview(
	backlog: Backlog,
	reviewed: Item,
	outcome: Exclude<QaReview, { unavailable: string }>,
	cwd: string,
	prefix = "",
	signal?: AbortSignal,
): Promise<{ recorded: boolean; finding?: QaFinding }> {
	const note = `${prefix}${applyReview(outcome)}`;
	const recorded = await oneWrite(() =>
		backlog.store.transactionWhenReady(() => backlog.store.settleOwedReview(reviewed, note, backlog.actor), signal),
	);
	if (recorded) await dropTrees(cwd, reviewed.ref);
	if (!("verdict" in outcome) || outcome.verdict.verdict === "Ready") return { recorded };
	const { ref, title, version } = reviewed;
	return { recorded, finding: { ref, title, verdict: outcome.verdict.verdict, note, version, recorded } };
}

/**
 * Called when a reviewer has just started and answered: reviews the items whose review is owed, oldest first and one at a
 * time (at most `OWED_PER_START`), passing over those `skip` names and those a session reviews now. Any verdict records
 * the review on the item and clears the debt; one that is not Ready leaves its findings open in the note and never moves
 * the item. Stops at the first review that cannot run. Returns what to show the caller, empty when nothing was owed.
 */
export async function reviewOwed(
	backlog: Backlog,
	review: QaReviewer,
	ctx: FeatureContext,
	skip: (ref: string) => boolean,
	signal?: AbortSignal,
): Promise<SettledReview[]> {
	const owed = backlogQueries
		.owedReviewSeqs(backlog.store.agent.db, backlog.store.repo)
		.flatMap((seq) => (skip(`B${seq}`) ? [] : (backlog.store.get(seq) ?? [])))
		.filter((item) => !reviewRunning(item, Date.now()));
	const settled: SettledReview[] = [];
	for (const { ref } of owed.slice(0, OWED_PER_START)) {
		signal?.throwIfAborted();
		const item = backlog.store.get(ref);
		const completion = item?.completions.at(-1);
		if (!item || item.state !== "done" || item.closed || completion?.qa !== "owed") continue;
		if (skip(ref) || reviewRunning(item, Date.now())) continue;
		await backlog.store.startReview(item, signal);
		let verdict: string | undefined;
		try {
			const request = qaRequest(backlog, item, completion, await readTrees(ctx.cwd, ref));
			const outcome = await raceWithAbortSignal(review(request, ctx, signal), signal);
			if (!("verdict" in outcome)) {
				const why = "unavailable" in outcome ? outcome.unavailable : outcome.skipped;
				settled.push({ line: `${owed.length - settled.length} owed review(s), from ${ref}, still wait: ${why}` });
				return settled;
			}
			verdict = outcome.verdict.verdict;
			const result = await settleReview(backlog, item, outcome, ctx.cwd, "Owed review, now run. ", signal);
			settled.push({ line: owedLine(ref, verdict, result.recorded), finding: result.finding });
		} finally {
			await backlog.store.endReview(item, verdict);
		}
	}
	if (owed.length > OWED_PER_START)
		settled.push({ line: `${owed.length - OWED_PER_START} more owed review(s) wait for the next reviewer start.` });
	return settled;
}

function owedLine(ref: string, verdict: string, recorded: boolean): string {
	if (!recorded) return `${ref}: changed during owed QA; the verdict was not applied. Review the current item.`;
	if (verdict === "Ready") return `${ref}: owed QA review ran, Ready`;
	return `${ref}: owed QA review ran, ${verdict}: the findings are open in its note`;
}
