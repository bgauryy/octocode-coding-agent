/**
 * Context compaction for long sessions.
 *
 * Pure functions for compaction logic. The session manager handles I/O,
 * and after compaction the session is reloaded.
 */

import type { StreamFn, ThinkingLevel } from "@octocodeai/octocode-agent-core";
import type { RetryCallbacks, RetryPolicy } from "@octocodeai/octocode-ai";
import type { Model, Usage } from "@octocodeai/octocode-ai/compat";
import type { CachePreferences } from "@octocodeai/octocode-ai/utils/cache-policy";
import { renderPrompt } from "../prompt-template.ts";
import { combineUsage } from "../usage-totals.ts";
import { generateTurnPrefixSummary } from "./bounded-summary.ts";
import { boundSummary } from "./summary-budget.ts";
import { ledgerDetails, type LiftedBullet } from "./ledger.ts";
import {
	type CompactionPlanner,
	type CompactionPreparation,
	type CompactionSettings,
	createCompactionPlanner,
	type PrepareOptions,
	prepareCompaction,
} from "./planner.ts";
import { compactionThresholdTokens, DEFAULT_SUMMARY_CHARS, inputRoomTokens, replyFloorTokens } from "./settings.ts";
import { generateSummaryWithUsage } from "./summarization.ts";
import type { SummaryFocus } from "./summary-focus.ts";
import { withTurnContext } from "./summary-format.ts";
import type { CompactionResult } from "./types.ts";
import { computeFileLists, formatFileOperations } from "./utils.ts";

export {
	type CompactionPlanner,
	type CompactionPreparation,
	type CompactionSettings,
	createCompactionPlanner,
	type PrepareOptions,
	prepareCompaction,
};

// Token calculation
// ============================================================================

/**
 * Check if compaction should trigger based on context usage. A window of 0 or less is unknown, so there is no threshold.
 */
export function shouldCompact(contextTokens: number, contextWindow: number, settings: CompactionSettings): boolean {
	if (!settings.enabled || !(contextWindow > 0)) return false;
	return contextTokens > compactionThresholdTokens(contextWindow, settings);
}

/**
 * Whether a request of `contextTokens` would not fit `contextWindow` at all: it leaves less than the reply's floor
 * (`replyFloorTokens`, with the model's `maxOutputTokens`) free. This is the hard limit, past the threshold. A window of 0
 * or less is unknown, so nothing exceeds it.
 */
export function exceedsContextWindow(
	contextTokens: number,
	contextWindow: number,
	settings: CompactionSettings,
	maxOutputTokens?: number,
): boolean {
	if (!settings.enabled || !(contextWindow > 0)) return false;
	return (
		contextTokens >
		inputRoomTokens(contextWindow, replyFloorTokens(settings.reserveTokens, maxOutputTokens), settings.maxInputTokens)
	);
}

// Main compaction function
// ============================================================================

/**
 * Generate summaries for compaction using prepared data.
 * Returns CompactionResult - SessionManager adds uuid/parentUuid when saving.
 *
 * @param preparation - Pre-calculated preparation from prepareCompaction()
 * @param customInstructions - Optional focus for the summary, labelled by who wrote it (a string is the user's); a split
 * turn sends it with the history request, or with the turn-prefix request when there is no history to summarize, never
 * with both
 * @param sessionId - Optional routing session ID; with `cache`, the session's cache preferences, so the summary request
 * is routed and cached as the session's own are (without them: a fresh id and no cache writes)
 */
export async function compact(
	preparation: CompactionPreparation,
	model: Model<any>,
	apiKey: string | undefined,
	headers?: Record<string, string>,
	customInstructions?: string | SummaryFocus,
	signal?: AbortSignal,
	thinkingLevel?: ThinkingLevel,
	streamFn?: StreamFn,
	env?: Record<string, string>,
	retry?: RetryPolicy,
	callbacks?: RetryCallbacks,
	sessionId?: string,
	cache?: CachePreferences,
): Promise<CompactionResult> {
	const {
		firstKeptEntryId,
		messagesToSummarize,
		turnPrefixMessages,
		isSplitTurn,
		tokensBefore,
		previousSummary,
		fileOps,
	} = preparation;

	// Generate summaries and merge into one
	let summary: string;
	let summaryUsage: Usage;
	// The carried bullets the model lifted (`ledger.ts`), recorded with the compaction.
	let lifted: LiftedBullet[] = [];
	// Messages the summary request left out because they did not fit: the reader of the summary is told how many.
	let dropped = 0;

	if (isSplitTurn && turnPrefixMessages.length > 0) {
		let historyText = previousSummary ?? "No prior history.";
		let historyUsage: Usage | undefined;
		if (messagesToSummarize.length > 0) {
			const historyResult = await generateSummaryWithUsage(
				messagesToSummarize,
				model,
				preparation.settings?.reserveTokens,
				apiKey,
				headers,
				signal,
				customInstructions,
				previousSummary,
				thinkingLevel,
				streamFn,
				env,
				retry,
				callbacks,
				sessionId,
				cache,
				preparation.settings?.summaryChars,
			);
			historyText = historyResult.text;
			historyUsage = historyResult.usage;
			lifted = historyResult.lifted;
			dropped = historyResult.dropped;
		}
		const turnPrefixResult = await generateTurnPrefixSummary(
			turnPrefixMessages,
			model,
			apiKey,
			headers,
			env,
			signal,
			thinkingLevel,
			streamFn,
			retry,
			callbacks,
			sessionId,
			messagesToSummarize.length > 0 ? undefined : customInstructions,
			cache,
		);
		// One checkpoint: the turn's prefix is a section of it, ahead of its closing TL;DR.
		summary = withTurnContext(historyText, turnPrefixResult.text);
		summaryUsage = historyUsage ? combineUsage(historyUsage, turnPrefixResult.usage) : turnPrefixResult.usage;
	} else {
		// Just generate history summary
		const result = await generateSummaryWithUsage(
			messagesToSummarize,
			model,
			preparation.settings?.reserveTokens,
			apiKey,
			headers,
			signal,
			customInstructions,
			previousSummary,
			thinkingLevel,
			streamFn,
			env,
			retry,
			callbacks,
			sessionId,
			cache,
			preparation.settings?.summaryChars,
		);
		summary = result.text;
		summaryUsage = result.usage;
		lifted = result.lifted;
		dropped = result.dropped;
	}
	summary = boundSummary(summary, preparation.settings?.summaryChars ?? DEFAULT_SUMMARY_CHARS);
	if (dropped > 0) summary += `\n\n${renderPrompt("workflows/compaction/dropped-summary-note.md", { dropped })}`;

	const { readFiles, modifiedFiles } = computeFileLists(fileOps);
	summary += formatFileOperations(readFiles, modifiedFiles);

	if (!firstKeptEntryId) {
		throw new Error("First kept entry has no id");
	}

	return {
		summary,
		firstKeptEntryId,
		tokensBefore,
		usage: summaryUsage,
		details: { readFiles, modifiedFiles, ...ledgerDetails(summary, lifted) },
	};
}
