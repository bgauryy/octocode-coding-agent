/**
 * The compaction summary requested ahead of the threshold (`session_compact_prewarm`), so the compaction that follows
 * does not hold the turn while the model writes it. The threshold compaction takes it, and so does the agent's own
 * request (its `compact` tool at a task boundary), which runs the same plan: its focus then reaches the agent after the
 * compaction instead of a new summary being paid for.
 *
 * Only the cache-sharing request is sent early (`shared-summary.ts`): it reads the session's cached prefix, as the
 * compaction's own request would. When it cannot be used, nothing is kept and the compaction requests its summary as
 * it always did. The compaction takes the early summary only for the same plan (model, cut point, summarized messages
 * and thinking level). The file lists are rebuilt then, since the run may have touched files in between.
 *
 * Each step leaves a note in the session (`record.ts`, kind `early-summary`): requested, ready, why it cannot be used,
 * and, when the compaction does not take it or a newer plan replaces it, that it was discarded and whether its request
 * had finished (billed) or was still running, so speculative spend that bought nothing can be counted. The compaction
 * entry says in its `details` that its summary was requested early, how long it waited, and which usage entries paid
 * for it.
 */

import type { Api, Model } from "@octocodeai/octocode-ai";
import { earlySummaryKey, paidSummaryKey } from "./summary-cache.ts";
import { paidSummaryOf } from "./paid-summary.ts";
import { asRecord, errorMessage } from "@octocodeai/octocode-contracts/guards";
import { UsagePersistenceError } from "../../core/usage-totals.ts";
import type { CompactionPreparation, CompactionResult } from "../../core/compaction/index.ts";
import { ATTEMPT_IDS_DETAILS, compactionAttemptIds } from "../../core/compaction/outcome.ts";
import { focusBlock } from "../../core/compaction/summary-focus.ts";
import { computeFileLists, formatFileOperations } from "../../core/compaction/utils.ts";
import type {
	FeatureContext,
	SessionBeforeCompactEvent,
	SessionCompactPrewarmEvent,
	SetupPick,
} from "../../core/features/index.ts";
import { type PrewarmWatch, prewarmWatchOf } from "../monitor/attention/prewarm.ts";
import { recordCompactionNote } from "./record.ts";
import { sharedSummary, type SummaryApi } from "./shared-summary.ts";

interface EarlySummary {
	plan: string;
	signal: AbortSignal;
	requestedAt: number;
	/** The summary and the file lists it ends with, or undefined when the request failed, was unusable or was aborted. */
	written: Promise<{ result: CompactionResult; lists: string } | UsagePersistenceError | undefined>;
	/** The request has ended (with or without a usable summary). */
	settled: boolean;
	/** Stops the request this entry owns; the event's own signal belongs to the caller. */
	cancel: () => void;
	/** The compaction-prewarm rule of the session it was requested for: told when it was billed for nothing. */
	watch: PrewarmWatch;
}

/** Notes, in the session the summary was requested for, that an early summary was not used and why. */
type DiscardNote = (reason: string) => void;

function discarded(entry: EarlySummary, reason: string, note: DiscardNote | undefined): void {
	entry.watch.wasted("discarded");
	note?.(
		entry.settled
			? `the early summary was discarded after its request finished (billed, not used): ${reason}`
			: `the early summary was discarded while its request was running: ${reason}`,
	);
}

/** Why a compaction does not take the early summary, for its discard note. */
function skipReason(
	paidAlready: boolean,
	downshift: boolean,
	event: { reason: string; customInstructions?: string; requestedBy?: string },
): string {
	if (paidAlready) return "a summary of the same input was already paid for";
	if (downshift) return "the compaction summarizes on the model before a downshift";
	if (event.customInstructions && event.reason === "manual" && event.requestedBy === "user")
		return "the user's compaction has its own focus";
	if (event.customInstructions) return "the compaction has its own instructions";
	return `the compaction is ${event.reason}, not at the threshold`;
}

/**
 * Drops this session's early summary when the compaction will not take it (a manual or focused compaction, a
 * downshift, a summary already paid for), noting why. Does nothing when there is none.
 */
export function discardEarlySummary(sessionManager: object, reason: string, note: DiscardNote): void {
	const entry = early.get(sessionManager);
	if (!entry) return;
	early.delete(sessionManager);
	entry.cancel();
	discarded(entry, reason, note);
}

/** The early summary of each session (by its session manager). */
const early = new WeakMap<object, EarlySummary>();

const fileLists = (preparation: CompactionPreparation) => {
	const lists = computeFileLists(preparation.fileOps);
	return { lists, text: formatFileOperations(lists.readFiles, lists.modifiedFiles) };
};

/**
 * Sends the cache-sharing summary request for the event's plan and keeps its result for `takeEarlySummary`. Not awaited
 * by the caller. `cold`: the session's cache entry has expired, so the request would bill the whole input beside the
 * run; it is left to the compaction.
 */
export function startEarlySummary(
	api: SummaryApi,
	event: SessionCompactPrewarmEvent,
	ctx: Pick<FeatureContext, "cwd" | "model" | "modelRegistry" | "sessionManager">,
	cold: boolean,
): void {
	const model = ctx.model;
	if (!model || cold || event.signal.aborted) return;
	const { preparation, signal } = event;
	// A checkpoint save may have failed after its summary was billed. Reuse it on retry without
	// starting a speculative call that the foreground compaction would immediately discard.
	const thinking = api.models.getThinkingLevel();
	const forced = event.summaryRequest?.forceSystemPrompt;
	const paid = paidSummaryOf(ctx.sessionManager);
	if (paid && paid.key === paidSummaryKey(model, preparation, undefined, thinking, forced)) return;
	const plan = earlySummaryKey(model, preparation, thinking, forced);
	const recordUsage = api.usage.createRecorder("compaction_attempt");
	const watch = prewarmWatchOf(api);
	const requestedAt = Date.now();
	// The request runs under its own signal, so a newer request for the session can stop it without touching the caller's.
	const own = new AbortController();
	const requestSignal = AbortSignal.any([signal, own.signal]);
	const note = (text: string) => {
		if (!requestSignal.aborted) recordCompactionNote(api, "early-summary", text);
	};
	note(
		`requested the compaction summary ahead of the threshold, beside the run (about ${preparation.tokensBefore.toLocaleString("en-US")} tokens in context)`,
	);
	let unusable: string | undefined;
	const written = sharedSummary(
		api,
		{ ...event, signal: requestSignal },
		ctx,
		model,
		// No focus: the plan's compaction may be the threshold's or the agent's, whose focus follows the summary.
		"",
		(reason) => {
			unusable = reason;
		},
		// The recorder captured its originating session; dropping a plan does not undo reported spend.
		recordUsage,
		false,
		false,
		// Speculative: sent as background work over a reusable prefix only; history rewrites can make it cold after the TTL check.
		true,
	)
		.then((result) => {
			if (requestSignal.aborted) return undefined;
			const seconds = ((Date.now() - requestedAt) / 1000).toFixed(1);
			if (!result) {
				note(`the early summary cannot be used (${unusable ?? "cancelled"}); the compaction requests its own`);
				watch.wasted("failed", `the early summary cannot be used (${unusable ?? "cancelled"})`);
				return undefined;
			}
			note(`the early summary is ready after ${seconds} s; the compaction uses it without waiting`);
			return { result, lists: fileLists(preparation).text };
		})
		.catch((error: unknown) => {
			if (!requestSignal.aborted) watch.wasted("failed", errorMessage(error));
			// A failed receipt is a checkpoint failure. Carry it as data until the compaction takes this plan.
			if (error instanceof UsagePersistenceError) return error;
			return undefined;
		});
	const entry: EarlySummary = { plan, signal, requestedAt, written, settled: false, cancel: () => own.abort(), watch };
	void written.finally(() => {
		entry.settled = true;
	});
	// A second prewarm replaces the first: its request is stopped instead of running on, billed, with nobody to take it.
	const replaced = early.get(ctx.sessionManager);
	if (replaced) {
		replaced.cancel();
		replaced.watch.wasted("replaced");
		note(
			replaced.settled
				? "the early summary was replaced by a newer plan's after its request finished (billed, not used)"
				: "the early summary was replaced by a newer plan's while its request was running",
		);
	}
	early.set(ctx.sessionManager, entry);
}

/**
 * The early summary for this plan, waited for when it is still being written; undefined when there is none, it is for
 * another plan, it failed or `signal` aborts first. Taken once: the caller keeps it as its paid summary. `early` says
 * when it was requested and how long this call waited for it (0: it was ready).
 */
export async function takeEarlySummary(
	sessionManager: object,
	model: Model<Api>,
	preparation: CompactionPreparation,
	thinking: string,
	signal: AbortSignal,
	forcedSystemPrompt?: string,
	note?: DiscardNote,
	/** Text placed after the summary's body and before its file lists (an item focus the early request did not see). */
	appended = "",
): Promise<{ result: CompactionResult; early: { requestedAt: string; waitedMs: number } } | undefined> {
	const entry = early.get(sessionManager);
	if (!entry) return undefined;
	early.delete(sessionManager);
	if (signal.aborted) {
		entry.cancel();
		discarded(entry, "the compaction was cancelled", note);
		return undefined;
	}
	if (entry.signal.aborted) {
		const cause =
			typeof entry.signal.reason === "string" && entry.signal.reason
				? entry.signal.reason
				: "the branch, model or settings changed";
		discarded(entry, `its plan was dropped (${cause})`, note);
		return undefined;
	}
	if (entry.plan !== earlySummaryKey(model, preparation, thinking, forcedSystemPrompt)) {
		entry.cancel();
		discarded(entry, "it was written for another plan (cut point, messages, model or instructions differ)", note);
		return undefined;
	}
	let stop: (() => void) | undefined;
	const aborted = new Promise<undefined>((resolve) => {
		stop = () => {
			entry.cancel();
			resolve(undefined);
		};
		signal.addEventListener("abort", stop, { once: true });
		entry.signal.addEventListener("abort", stop, { once: true });
	});
	const waitingSince = Date.now();
	const written = await Promise.race([entry.written, aborted]);
	const waitedMs = Date.now() - waitingSince;
	if (stop) {
		signal.removeEventListener("abort", stop);
		entry.signal.removeEventListener("abort", stop);
	}
	if (signal.aborted || entry.signal.aborted) {
		discarded(
			entry,
			signal.aborted ? "the compaction was cancelled" : "its plan was dropped while the compaction waited",
			note,
		);
		return undefined;
	}
	if (!written) return undefined;
	if (written instanceof UsagePersistenceError) throw written;
	if (!written.result.summary.endsWith(written.lists)) {
		discarded(entry, "its file lists did not match", note);
		return undefined;
	}
	entry.watch.waited(waitedMs);
	const text = written.result.summary.slice(0, written.result.summary.length - written.lists.length);
	const now = fileLists(preparation);
	return {
		result: {
			...written.result,
			summary: `${text}${appended}${now.text}`,
			tokensBefore: preparation.tokensBefore,
			details: { ...asRecord(written.result.details), ...now.lists },
		},
		early: { requestedAt: new Date(entry.requestedAt).toISOString(), waitedMs },
	};
}

/**
 * The early summary a compaction can take: the threshold's without a focus of its own, the agent's own request
 * (`compact`), or a threshold compaction focused on finished items (its focus is appended to the summary), never one
 * written on another model or one already paid for. Otherwise the early summary is discarded,
 * with a note saying why. A taken summary names the usage entries that paid for it before this compaction started.
 */
export async function earlySummaryFor(
	api: SetupPick<"models", "getThinkingLevel"> & SetupPick<"session", "appendEntry">,
	event: Pick<
		SessionBeforeCompactEvent,
		"reason" | "requestedBy" | "customInstructions" | "preparation" | "signal" | "branchEntries"
	>,
	ctx: Pick<FeatureContext, "sessionManager">,
	model: Model<Api>,
	options: { paidAlready: boolean; downshift: boolean; forced?: string },
): Promise<{ result: CompactionResult; early: { requestedAt: string; waitedMs: number } } | undefined> {
	const note = (text: string) => recordCompactionNote(api, "early-summary", text);
	const items = event.requestedBy === "item" && !!event.customInstructions?.trim();
	const agent = event.reason === "manual" && (event.requestedBy === "agent" || event.requestedBy === "item");
	const eligible =
		!options.paidAlready &&
		!options.downshift &&
		(event.reason === "threshold" ? !event.customInstructions || items : agent || !event.customInstructions);
	if (!eligible) {
		discardEarlySummary(ctx.sessionManager, skipReason(options.paidAlready, options.downshift, event), note);
		return undefined;
	}
	const thinking = api.models.getThinkingLevel();
	const taken = await takeEarlySummary(
		ctx.sessionManager,
		model,
		event.preparation,
		thinking,
		event.signal,
		options.forced,
		note,
		items ? `\n\n${focusBlock({ text: event.customInstructions ?? "", source: "item" }).trim()}\n` : "",
	);
	if (!taken) return undefined;
	const attemptIds = compactionAttemptIds(event.branchEntries, taken.early.requestedAt);
	return {
		...taken,
		result: { ...taken.result, details: { ...asRecord(taken.result.details), [ATTEMPT_IDS_DETAILS]: attemptIds } },
	};
}
