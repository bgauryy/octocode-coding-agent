import type { FeatureContext } from "../../core/features/index.ts";
import type { Item } from "./item.ts";
import type { QaTrees } from "./qa-baseline.ts";
import type { QaItemContext } from "./qa-context.ts";
import { type CompletionReceipt, QA_OWED_PREFIX, QA_SKIPPED_PREFIX } from "./receipts.ts";

/** `backlog.qa`: which completions a reviewer checks. */
export type QaMode = "important" | "all" | "off";

/** What the reviewer answers, in the words of the `octocode-code-review` skill: ready, changes required, verification incomplete. */
export const QA_VERDICTS = ["Ready", "Changes required", "Verification incomplete"] as const;
export type QaVerdictWord = (typeof QA_VERDICTS)[number];

interface QaVerdict {
	verdict: QaVerdictWord;
	summary: string;
	/** Defects in the item's own changes: what makes the verdict. */
	findings: string[];
	/** What the reviewer saw that is not the item's doing (other agents' edits, failures they caused): named, never a blocker. */
	context?: string[];
	/** The reviewer's own closing notes (Noticed, For coordinator, Ask user), when it wrote any. */
	notes?: string;
}

/**
 * What the reviewer is given of the completion a holder reports. It judges what changed from `baseline` (the working tree
 * at the claim) to `reported` (the one at `done`), not what was there before or came later.
 */
export interface QaRequest extends QaTrees {
	ref: string;
	title: string;
	goal: string;
	summary: string;
	verification: string;
	/** What the shell receipt the completion cites showed, when it cites one; also stated in `verification`. */
	receipt?: CompletionReceipt;
	files: string[];
	/** The pull request the item links, when it links one: the review then follows the pull-request skill. */
	pullRequest?: string;
	/** The item's plan, evidence, links, paths and latest notes: the reviewer cannot read the backlog itself. */
	context?: QaItemContext;
}

const PULL_REQUEST_URL = /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+/;

/** The first GitHub pull request among an item's external links. */
export function linkedPullRequest(links: Item["links"]): string | undefined {
	for (const link of links)
		if (link.target?.resource === "external" && PULL_REQUEST_URL.test(link.target.url)) return link.target.url;
	return undefined;
}

/**
 * A verdict with the model that gave it and what the review cost, or why no review ran (the item then completes with that
 * note): `skipped` when QA is not configured (no small model), `unavailable` when a reviewer was due but could not start or
 * finish (the review is then owed and reruns when one can).
 */
export type QaReview =
	| { verdict: QaVerdict; model: string; cost: number }
	| { skipped: string }
	| { unavailable: string };

/** A review that gave a verdict. */
type QaVerdictReview = Extract<QaReview, { verdict: QaVerdict }>;

/** Runs one review; never rejects for an expected cause: no small model is `skipped`, a reviewer that cannot start or times out is `unavailable`. */
export type QaReviewer = (request: QaRequest, ctx: FeatureContext, signal?: AbortSignal) => Promise<QaReview>;

/** Items checked by `important`: a p0 or p1 feature or bug. Research and epics never are; `all` adds the rest except epics. */
const IMPORTANT_TYPES: readonly string[] = ["feature", "bug"];

/** The verification statuses that report a risk: a check that failed or did not run. A check named without a result is not one. */
const RISKY_STATUSES: readonly string[] = ["failed", "not_run"];

/** Files that are documentation, not code: a quick item that touched only these needs no review. */
const DOC_FILE = /\.(?:md|mdx|markdown|txt|rst|adoc)$/i;

/** Whether any of `files` is code (anything but documentation). */
const touchesCode = (files: readonly string[]): boolean => files.some((file) => !DOC_FILE.test(file));

/** The words a reply uses for a verification status. */
const STATUS_WORDS: Record<string, string> = {
	passed: "check passed",
	not_applicable: "no check applies",
	not_stated: "check stated",
	failed: "check failed",
	not_run: "check not run",
};

/** What the gate decides for one completion: a review, or the reason none runs (the `done` reply's QA line). */
export type QaCoverage = { review: true } | { review: false; reason: string };

/**
 * The one rule for when QA runs on a `done` that carries a completion, by risk rather than wording: never in mode `off`
 * and never for an epic; in mode `all` always; else whenever the check failed or did not run, or the summary admits a
 * gap (`gap`); a quick item also when it changed code; a standard item also when it is a p0 or p1 feature or bug.
 */
export function qaCoverage(
	item: Pick<Item, "type" | "priority" | "size">,
	mode: QaMode,
	verificationStatus: string = "passed",
	files: readonly string[] = [],
	gap = false,
): QaCoverage {
	if (mode === "off") return { review: false, reason: "QA: off (backlog.qa)" };
	if (item.type === "epic") return { review: false, reason: "QA: not required (epic)" };
	if (mode === "all" || gap || RISKY_STATUSES.includes(verificationStatus)) return { review: true };
	if (item.size === "quick" && !touchesCode(files))
		return { review: false, reason: "QA: not required (quick, no code changed)" };
	if (IMPORTANT_TYPES.includes(item.type) && item.priority <= 1) return { review: true };
	const check = STATUS_WORDS[verificationStatus] ?? verificationStatus;
	return { review: false, reason: `QA: not required (p${item.priority} ${item.type}, ${check})` };
}

/** Whether `qaCoverage` asks for a review. */
export function qaRequired(
	item: Pick<Item, "type" | "priority" | "size">,
	mode: QaMode,
	verificationStatus: string = "passed",
	files: readonly string[] = [],
	gap = false,
): boolean {
	return qaCoverage(item, mode, verificationStatus, files, gap).review;
}

/** What the reviewer named as not this item's doing, one list after the findings. */
const contextLines = (verdict: QaVerdict): string =>
	verdict.context?.length ? `\nContext, not blocking:\n${bullets(verdict.context)}` : "";

const bullets = (findings: readonly string[]): string => findings.map((finding) => `- ${finding}`).join("\n");

/** The note a review leaves on the item: the verdict, the model and its cost, the summary and every finding. */
function qaNote(review: QaVerdictReview): string {
	const { verdict, model, cost } = review;
	const head = `QA ${verdict.verdict} (${model}, $${cost.toFixed(4)}): ${verdict.summary}`;
	const found = verdict.findings.length ? `\n${bullets(verdict.findings)}` : "";
	const notes = verdict.notes ? `\nReviewer notes:\n${verdict.notes}` : "";
	return `${head}${found}${contextLines(verdict)}${notes}`;
}

/** The note of a review owed because no reviewer could start: says the cause and what happens next. */
const owedNote = (cause: string): string =>
	`${QA_OWED_PREFIX} the independent review did not run (${cause}); it reruns when a reviewer can start. The item is done on the holder's word until then.`;

/** What a verdict that is not Ready adds to its note: the item is done and the findings stay open on it. */
const OPEN_FINDINGS = "The item is done with these findings open: file a follow-up or reopen it to address them.";

/**
 * Applies a review before the completion is written; only a session that is not a subagent runs one (a subagent may not move an item to the backlog). Returns the note to
 * record with the completion and show in the reply, whatever the verdict: a verdict that is not Ready never blocks, its findings stay open on the item; a skip or an unavailable reviewer returns a note saying so
 * (the latter marks the review owed).
 */
export function applyReview(review: QaReview): string {
	if ("skipped" in review)
		return `${QA_SKIPPED_PREFIX} UNVERIFIED, no independent review ran (${review.skipped}). The item is done on the holder's word.`;
	if ("unavailable" in review) return owedNote(review.unavailable);
	const note = qaNote(review);
	return review.verdict.verdict === "Ready" ? note : `${note}\n${OPEN_FINDINGS}`;
}
