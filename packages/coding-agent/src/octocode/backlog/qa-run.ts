import type { FeatureContext } from "../../core/features/index.ts";
import type { Backlog } from "./context.ts";
import type { Item } from "./item.ts";
import { qaItemContext } from "./qa-context.ts";
import {
	applyReview,
	capNote,
	linkedPullRequest,
	type QaCoverage,
	qaCoverage,
	type QaMode,
	type QaReview,
	type QaReviewer,
} from "./qa-gate.ts";
import { QA_ROUND_CAP } from "./review-marker.ts";
import { readBaseline } from "./qa-baseline.ts";
import { recordUnavailable, reviewOwed } from "./qa-owed.ts";
import { sendBackOf } from "./qa-send-back.ts";
import { qaVerification } from "./receipts.ts";
import { completionInput } from "./tool-arguments.ts";

/**
 * Phrasings by which a holder admits the goal is unmet: the goal named as not met, a leading "not done" or "incomplete",
 * "partially implemented", or work it could not finish. A mere mention ("partial coverage is a known gap", "nothing
 * partial remains") is not an admission.
 */
const GAP = new RegExp(
	[
		"\\bgoal (?:is |was )?(?:not|un) ?(?:yet |fully )?(?:met|achieved)\\b",
		"\\bgoal unmet\\b",
		"^\\s*(?:not done|not finished|incomplete|unfinished|gap:)",
		"\\bpartially (?:done|implemented|met|complete[d]?|fixed|finished)\\b",
		"\\bonly partly\\b",
		"\\bnot (?:yet|fully) (?:implemented|finished|done|met|complete[d]?)\\b",
		"\\b(?:could not|couldn't|did not|didn't|was not able to) (?:fully )?(?:meet|finish|complete|implement|achieve|fix)\\b",
	].join("|"),
	"i",
);

/** True when the completion summary admits the goal is not (fully) met: such a completion is reviewed whatever the item's priority. */
export const admitsGap = (summary: string): boolean => GAP.test(summary);

/** What the QA step of `done` gives the write and the reply: the note to record with the completion, or why no review ran. */
export type DoneReview = { note: string } | { reason: string };

/** The prefix of the note a review that sent the item back leaves (`qaNote`). */
const SENT_BACK = /^QA (?:Changes required|Verification incomplete) \(/;

/**
 * The findings of the newest review that sent `item` back during its current claim, read from that review's note (its
 * bullet lines right after the head); empty when none did.
 */
function previousFindings(backlog: Backlog, item: Item): string[] {
	if (!item.review?.round) return [];
	const since = item.startedAt ?? 0;
	const note = backlog.store
		.notes(item, -1, 0, "note")
		.filter((entry) => entry.at >= since)
		.map((entry) => entry.text.split("\n\n").find((part) => SENT_BACK.test(part)))
		.findLast((text) => text !== undefined);
	if (!note) return [];
	const findings: string[] = [];
	for (const line of note.split("\n").slice(1)) {
		if (!line.startsWith("- ")) break;
		findings.push(line.slice(2));
	}
	return findings;
}

/** Whether this claim used up its automatic reviews: `QA_ROUND_CAP` ran and the last did not pass. */
const capped = (item: Item): boolean => (item.review?.round ?? 0) >= QA_ROUND_CAP && item.review?.verdict !== "Ready";

/**
 * The QA step of `done`, before the completion is written: for an item the gate covers (`qaCoverage`), a reviewer reads
 * the reported completion. Returns the note to record with the completion (the verdict, or why none ran), or the reason
 * no review ran; throws, after noting the findings, when the reviewer sends the item back. Once `QA_ROUND_CAP` reviews
 * of this claim sent it back, no review runs: the item completes with the last findings recorded as open. While the review runs the item stays ongoing, held by the holder,
 * and carries the review marker (`isUnderReview`), cleared on the verdict; the reviewer child carries no item.
 */
export async function reviewBeforeDone(
	backlog: Backlog,
	item: Item,
	completion: unknown,
	mode: QaMode,
	review: QaReviewer,
	ctx: FeatureContext,
	signal?: AbortSignal,
	/** `started`: a review of this completion already under way (a batch starts them ahead); `reviewing` is told when one is awaited. */
	options: { started?: Promise<QaReview | undefined>; reviewing?: () => void } = {},
): Promise<DoneReview> {
	const coverage = qaDecision(item, completion, mode);
	if (!coverage.review) return { reason: coverage.reason };
	if (capped(item)) return { note: capNote(QA_ROUND_CAP, previousFindings(backlog, item)) };
	options.reviewing?.();
	const round = await backlog.store.startReview(item, signal);
	let verdict: string | undefined;
	try {
		const outcome = await (options.started ?? requestReview(backlog, item, completion, mode, review, ctx, signal));
		if (!outcome) return { reason: "QA: not required" };
		signal?.throwIfAborted();
		if ("verdict" in outcome) verdict = outcome.verdict.verdict;
		// A reviewer that cannot start owes the review: the event says so for hooks and the web view; `done` goes on.
		if ("unavailable" in outcome) await recordUnavailable(backlog, item, outcome.unavailable, signal);
		// A reviewer that just answered proves one can start: the reviews owed from earlier outages run now.
		const reran = "verdict" in outcome ? await reviewOwed(backlog, review, ctx, item.ref, signal) : [];
		const note = await applyReview(item, outcome, sendBackOf(backlog, signal), { n: round, cap: QA_ROUND_CAP });
		return { note: reran.length ? `${note}\n${reran.join("\n")}` : note };
	} finally {
		await backlog.store.endReview(item, verdict);
	}
}

/** What the gate decides for this completion (`qaCoverage`): a review, or the reason none runs. */
function qaDecision(item: Item, completion: unknown, mode: QaMode): QaCoverage {
	if (completion === undefined) return { review: false, reason: "QA: not required (no completion)" };
	const given = completionInput(completion);
	return qaCoverage(
		item,
		mode,
		given.verification.status,
		given.files.map((file) => file.path),
		admitsGap(given.summary),
	);
}

/**
 * The completion as the holder gave it, when the gate covers this item's review and the claim has reviews left;
 * undefined when it does not (a batch starts no review ahead for it).
 */
export function coveredCompletion(item: Item, completion: unknown, mode: QaMode) {
	if (!qaDecision(item, completion, mode).review || capped(item)) return undefined;
	return completionInput(completion);
}

/** Runs the review of a covered completion (undefined when the mode does not cover it); the item is not touched. */
export async function requestReview(
	backlog: Backlog,
	item: Item,
	completion: unknown,
	mode: QaMode,
	review: QaReviewer,
	ctx: FeatureContext,
	signal?: AbortSignal,
): Promise<QaReview | undefined> {
	const given = coveredCompletion(item, completion, mode);
	if (!given) return undefined;
	const receipt = given.receipt === undefined ? undefined : backlog.receipts?.(given.receipt);
	const baseline = await readBaseline(ctx.cwd, item.ref);
	const previous = previousFindings(backlog, item);
	return review(
		{
			ref: item.ref,
			title: item.title,
			goal: item.goal,
			summary: given.summary,
			verification: qaVerification(given.verification, receipt),
			...(receipt ? { receipt } : {}),
			files: given.files.map((file) => file.path),
			pullRequest: linkedPullRequest(item.links),
			context: qaItemContext(backlog.store, item),
			...(baseline ? { baseline } : {}),
			...(previous.length ? { previous } : {}),
		},
		ctx,
		signal,
	);
}
