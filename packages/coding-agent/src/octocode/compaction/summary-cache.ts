import type { Api, Model } from "@octocodeai/octocode-ai";
import { sha256 } from "@octocodeai/octocode-common/atomic-file";
import type { CompactionPreparation } from "../../core/compaction/index.ts";

import { DEFAULT_SUMMARY_CHARS } from "../../core/compaction/settings.ts";

/** Inputs both requests depend on. File lists and token counts are rebuilt when taking an early summary. */
function summaryInputs(
	model: Model<Api>,
	preparation: CompactionPreparation,
	thinking: string,
	forcedSystemPrompt?: string,
) {
	return [
		model.provider,
		model.id,
		model.api,
		model.contextWindow,
		model.inputLimits?.maxInputTokens,
		preparation.settings.maxInputTokens,
		model.maxTokens,
		preparation.firstKeptEntryId,
		preparation.isSplitTurn,
		preparation.messagesToSummarize,
		preparation.turnPrefixMessages,
		preparation.previousSummary ?? null,
		preparation.settings.reserveTokens,
		preparation.settings.summaryChars ?? DEFAULT_SUMMARY_CHARS,
		thinking,
		forcedSystemPrompt,
	];
}

export function earlySummaryKey(
	model: Model<Api>,
	preparation: CompactionPreparation,
	thinking: string,
	forcedSystemPrompt?: string,
): string {
	return sha256(JSON.stringify(summaryInputs(model, preparation, thinking, forcedSystemPrompt)));
}

/** Reuse a paid summary only for the same content and output budget, including context edits with unchanged token estimates. */
export function paidSummaryKey(
	model: Model<Api>,
	preparation: CompactionPreparation,
	instructions: string | undefined,
	thinking: string,
	forcedSystemPrompt?: string,
): string {
	return sha256(
		JSON.stringify([
			...summaryInputs(model, preparation, thinking, forcedSystemPrompt),
			preparation.tokensBefore,
			[...preparation.fileOps.read].sort(),
			[...preparation.fileOps.edited].sort(),
			[...preparation.fileOps.written].sort(),
			instructions ?? null,
		]),
	);
}
