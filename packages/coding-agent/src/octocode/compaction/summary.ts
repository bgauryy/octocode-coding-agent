import { codeSections } from "./sections.ts";
export { USER_MESSAGES_SHARE, windowBudget } from "./sections.ts";
import type { NativeCompactionResult } from "../../core/compaction/native-result.ts";
import type { Api, Context, Model, SimpleStreamOptions } from "@octocodeai/octocode-ai";
import {
	compact,
	persistCheckpointText,
	SummaryOutputLimitError,
	SummaryProviderLimitError,
} from "../../core/compaction/index.ts";
import { focusBlock, type SummaryFocus } from "../../core/compaction/summary-focus.ts";
import type { FeatureContext, SessionBeforeCompactEvent } from "../../core/features/index.ts";
import type { SessionEntry } from "../../core/session-manager.ts";
import { nextSegment } from "../history/archive.ts";
import { notify } from "../shared/commands.ts";
import { asRecord, errorMessage } from "@octocodeai/octocode-contracts/guards";
import { SUMMARY_METHOD_DETAILS, summaryMethodOf } from "../shared/summary-method.ts";
import { cacheCold } from "./cache.ts";
import {
	SUMMARIZER_RESULT_CHARS,
	summarizerView,
	USER_MESSAGE_CHARS,
	USER_MESSAGES_CHARS,
	userMessagesSection,
} from "./checkpoint-text.ts";
import { splitSummary } from "../../core/compaction/summary-view.ts";
import { carriedUserMessages, type FallbackContinuity, persistenceFailure } from "./continuity.ts";
import { earlySummaryFor } from "./early-summary.ts";
import { LOADED_SKILLS_DETAILS } from "./loaded-skills.ts";
import { recordCompactionNote } from "./record.ts";
import { SAVED_RESULTS_DETAILS } from "./saved-results.ts";
import { sessionCachePreferences, sharedSummary, type SummaryApi } from "./shared-summary.ts";
import { previousFileLists } from "./previous-file-lists.ts";
import { noGainReason } from "./summary-gain.ts";
import { keepPaidSummary, paidSummaryOf } from "./paid-summary.ts";
import { paidSummaryKey } from "./summary-cache.ts";
import { transcriptNote, userText } from "./summary-text.ts";

export { SUMMARIZER_RESULT_CHARS, summarizerView, USER_MESSAGE_CHARS, USER_MESSAGES_CHARS, userMessagesSection };
export { transcriptNote, userText };

/**
 * The compaction summary. The model writes the checkpoint (`core/compaction/summary-format.ts`) under the required
 * preservation rules, with the compaction's focus labelled by who wrote it, the user or the agent's `compact` tool
 * (`core/compaction/summary-focus.ts`), and code carries its standing constraints and decisions (`ledger.ts`):
 * on the session's own model as one more request of the session, which the prompt cache holds (`shared-summary.ts`),
 * else (an overflow, a downshift, blocked images, any failure) through the exported `compact()` over the serialized
 * conversation (same cut point, split-turn handling, iterative update of the previous summary and file lists), routed
 * and cached as the session's requests are. Code, not the model, then appends the files Octocode saved from the
 * summarized results (`saved-results.ts`, carried like the file lists), the user's messages word for word (within a
 * budget, carried across compactions), the transcript that still holds every detail and the skills loaded so far
 * (`loaded-skills.ts`), and the backlog items this session holds and its running background work, read from the tools
 * (`live-state.ts`). Any failure
 * returns nothing, and Octocode writes its default summary; the same additions then follow it as one message
 * (`continuity.ts`).
 */

/**
 * Octocode carries the file lists of the previous summary forward only when Octocode wrote it; this summary is a hook's, so its
 * lists (the same `readFiles`/`modifiedFiles` details) are added back to the preparation here (in place).
 */
export function carryFileLists(
	preparation: Pick<SessionBeforeCompactEvent["preparation"], "fileOps">,
	branch: readonly SessionEntry[],
): void {
	const previous = previousFileLists(branch);
	if (!previous?.fromHook) return;
	for (const file of previous.readFiles) preparation.fileOps.read.add(file);
	for (const file of previous.modifiedFiles) preparation.fileOps.edited.add(file);
}

/** The cache-sharing request was unusable: the summary is a standalone request over the serialized conversation, which the prompt cache does not hold. */
function notifyStandalone(ctx: Pick<FeatureContext, "hasUI" | "ui">, reason: string): void {
	if (ctx.hasUI)
		notify(
			ctx.ui,
			`Octocode could not write the compaction summary inside the session's cached request (${reason}); it sends the conversation again as a standalone request, which the prompt cache does not hold.`,
			"warning",
		);
}

export { SUMMARY_METHOD_DETAILS, summaryMethodOf };

/**
 * Octocode's compaction result, or undefined to let Octocode write its default summary (the reason is recorded in the
 * session). When Octocode's summary requests failed, `fallback` holds the sections code appends, for that summary.
 */
export async function writeSummary(
	api: SummaryApi,
	event: SessionBeforeCompactEvent,
	ctx: Pick<FeatureContext, "cwd" | "model" | "modelRegistry" | "sessionManager" | "hasUI" | "ui">,
	summaryModel?: Model<Api>,
	fallback?: FallbackContinuity,
	/** The agent that started this one, when it is a subagent: its mail to this agent is kept word for word. */
	parentId?: string,
	/** The lifetime of the session's history cache entry (`promptCacheTtlMs`): past it, the shared request does not cache its history. */
	cacheTtlMs?: number,
	/** The Recovery lines for the state the tools report (`live-state.ts`), read when the summary is written, never from the model. */
	liveState?: () => readonly string[],
	/** The lifetime of the instruction entry when it outlives the history's (`long` tier); the history's when omitted. */
	instructionTtlMs?: number,
): Promise<NativeCompactionResult | undefined> {
	// A compaction before a downshift summarizes on the model the context still fits.
	const model = summaryModel ?? ctx.model;
	if (event.signal.aborted) return undefined;
	if (!model) {
		recordCompactionNote(api, "default-summary", "no model is selected for the summary");
		return undefined;
	}
	// How long the summary held the compaction: recorded in its method details for the profiler.
	const startedAt = Date.now();
	// The archive writes this compaction's messages as the next segment once it succeeds (`register.ts`).
	const segment = nextSegment();
	// An in-memory session has no file to save to: long texts stay inline, cut with a marker.
	const sessionFile = ctx.sessionManager.getSessionFile();
	const saveText = sessionFile ? (text: string) => persistCheckpointText(text, sessionFile) : null;
	// The model updates only its own part of the previous summary; code carries the user messages and the note.
	const previous =
		event.preparation.previousSummary === undefined ? undefined : splitSummary(event.preparation.previousSummary);
	const kept = carriedUserMessages(previous, event.branchEntries);
	const automatic = event.reason === "threshold" || event.reason === "overflow";
	try {
		// Through the model registry, as Octocode's own session streams: request-time auth, and providers a feature registered.
		const recordUsage = api.usage.createRecorder("compaction_attempt");
		// Watched as the session watches its own summary (progress, a silent attempt retried), inside the usage record.
		const send = event.summaryRequest?.watch(ctx.modelRegistry.streamSimple.bind(ctx.modelRegistry));
		const stream = async (request: typeof model, context: Context, options?: SimpleStreamOptions) => {
			const prioritized = { ...options, requestPriority: "compaction" as const };
			const response = await (send?.(request, context, prioritized) ??
				ctx.modelRegistry.streamSimple(request, context, prioritized));
			const result = response.result().then((message) => {
				recordUsage(message);
				return message;
			});
			response.result = () => result;
			return response;
		};
		// The agent's own focus is its notes on what it needs next, never the user's words.
		const focus: SummaryFocus | undefined = event.customInstructions
			? { text: event.customInstructions, source: event.requestedBy ?? "user" }
			: undefined;
		// The standalone request's view of the messages: long tool results are saved whole and shown as references. Only
		// that request reads it (the shared one reads the session's own messages), so it is built only when it is sent.
		const standalonePreparation = () => ({
			...event.preparation,
			messagesToSummarize: summarizerView(event.preparation.messagesToSummarize, segment, saveText),
			turnPrefixMessages: summarizerView(event.preparation.turnPrefixMessages, segment, saveText),
			...(previous === undefined ? {} : { previousSummary: previous.body }),
		});
		const forced = event.summaryRequest?.forceSystemPrompt;
		const level = api.models.getThinkingLevel();
		const key = paidSummaryKey(model, event.preparation, focusBlock(focus) || undefined, level, forced);
		let paidSummary = paidSummaryOf(ctx.sessionManager);
		// The summary requested ahead of the threshold (`early-summary.ts`): ready, or waited for what is left of it.
		const taken = await earlySummaryFor(api, event, ctx, model, {
			paidAlready: paidSummary?.key === key,
			downshift: summaryModel !== undefined,
			forced,
		});
		if (event.signal.aborted) return undefined;
		if (taken) {
			paidSummary = { key, result: taken.result, method: { method: "cache-shared", early: taken.early } };
			keepPaidSummary(ctx.sessionManager, paidSummary);
		}
		if (paidSummary?.key !== key) {
			// An automatic compaction whose appended sections alone (unsaved) are as large as what the summary replaces cannot
			// free anything, so the model is not paid to write it.
			if (automatic) {
				const floor = codeSections(api, event, ctx, "", kept, segment, null, parentId, liveState);
				const futile = noGainReason(event.preparation, `${floor.body}${floor.messages}${floor.note}`);
				if (futile) return { cancel: true, failure: futile };
			}
			// On the session's own model the summary is asked for inside the session's request, which the prompt cache holds;
			// on another (a downshift) or when that fails, as a standalone request over the serialized conversation. After an
			// overflow the session's own request just failed for its size: sharing it would only fail again.
			const share = summaryModel === undefined && event.reason !== "overflow";
			let fallback =
				summaryModel !== undefined
					? `the summary ran on ${model.id}, the model before a downshift, not the session's own`
					: event.reason === "overflow"
						? "the context had overflowed the model's window, so sharing it would overflow again"
						: "the cache-sharing request was cancelled";
			const shared = share
				? await sharedSummary(
						api,
						event,
						ctx,
						model,
						focusBlock(focus),
						(reason, userChoice) => {
							fallback = reason;
							if (!userChoice) notifyStandalone(ctx, reason);
						},
						recordUsage,
						cacheCold(ctx.sessionManager, cacheTtlMs),
						cacheCold(ctx.sessionManager, instructionTtlMs ?? cacheTtlMs),
					)
				: undefined;
			// Passes the session's preferences with history `none`, so octocode-ai sends no cache markers and the adapters drop
			// their cache routing id (OpenCode still gets its `x-opencode-session` header, which its gateway requires): its
			// prompt (the summarizer's system prompt over the serialized conversation) is never sent again, so nothing would read
			// what it wrote.
			const written =
				shared ??
				(await compact(
					standalonePreparation(),
					model,
					undefined,
					undefined,
					focus,
					event.signal,
					api.models.getThinkingLevel(),
					stream,
					undefined,
					event.summaryRequest?.retry,
					event.summaryRequest?.callbacks,
					ctx.sessionManager.getSessionId(),
					{ ...sessionCachePreferences(ctx, model, api.settings.get()), cacheRetention: "none" },
				));
			// A cancelled compaction saves nothing, so a summary that returned after the cancel is not kept either.
			if (event.signal.aborted) return undefined;
			// Kept until the same input is summarized again: a failure after this call must not make the next turn pay again.
			paidSummary = {
				key,
				result: written,
				method: shared ? { method: "cache-shared" } : { method: "standalone", reason: fallback },
			};
			keepPaidSummary(ctx.sessionManager, paidSummary);
		}
		const { result, method } = paidSummary;
		const { saved, skills, body, messages, note } = codeSections(
			api,
			event,
			ctx,
			result.summary,
			kept,
			segment,
			saveText,
			parentId,
			liveState,
		);
		// An automatic compaction that frees nothing is not committed: the next one would only come sooner. A manual one
		// is the user's (or the agent's `compact`) request, and commits.
		const futile = automatic ? noGainReason(event.preparation, `${body}${messages}${note}`) : undefined;
		if (futile) return { cancel: true, failure: futile };
		const details = {
			...asRecord(result.details),
			...(saved.length > 0 ? { [SAVED_RESULTS_DETAILS]: saved } : {}),
			...(skills.length > 0 ? { [LOADED_SKILLS_DETAILS]: skills } : {}),
			[SUMMARY_METHOD_DETAILS]: { ...method, ms: Date.now() - startedAt },
			// An early summary was written without this focus: the agent gets it back after the compaction (`compact` tool).
			...(focus ? { focus: { delivery: method.early && focus.source !== "item" ? "follow-up" : "summary" } } : {}),
		};
		return {
			compaction: {
				...result,
				usage: undefined,
				summary: `${body}${messages}${note}`,
				details,
			},
		};
	} catch (error) {
		const failed = persistenceFailure(api, ctx, error);
		if (failed) return failed;
		if (event.signal.aborted) return undefined;
		// The same model cannot write the summary: Octocode's default summary would send the same request once more.
		if (error instanceof SummaryOutputLimitError || error instanceof SummaryProviderLimitError)
			return { cancel: true, failure: error.message };
		// Octocode's default summary has none of what code appends: built now, from the same inputs and budgets, it follows
		// that summary as one message (`continuity.ts`). Saving its long texts can fail like Octocode's summary does.
		if (fallback) {
			try {
				const { body, messages, note } = codeSections(
					api,
					event,
					ctx,
					"",
					kept,
					segment,
					saveText,
					parentId,
					liveState,
				);
				fallback.hold(event.preparation.firstKeptEntryId, `${body}${messages}${note}`);
			} catch (sectionsError) {
				const sectionsFailed = persistenceFailure(api, ctx, sectionsError);
				if (sectionsFailed) return sectionsFailed;
				fallback.discard();
			}
		}
		recordCompactionNote(api, "default-summary", `Octocode's compaction summary failed (${errorMessage(error)})`);
		if (ctx.hasUI)
			notify(
				ctx.ui,
				`Octocode's compaction summary failed (${errorMessage(error)}); Octocode writes its default summary.`,
				"warning",
			);
		return undefined;
	}
}
