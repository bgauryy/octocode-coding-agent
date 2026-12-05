import { recordCompactionNote } from "./record.ts";
import type { FeatureContext, SetupPick, SessionCompactEvent } from "../../core/features/index.ts";
import { builtInCompactionSettings } from "../../core/compaction/settings.ts";
import { compactionThinking } from "../shared/tokens.ts";
import { limitsFor } from "./limits.ts";
import { contextTokens, toolDefinitionChars } from "./context-size.ts";
import type { CompactionPacing, PacingMeasure } from "./pacing-state.ts";

/**
 * What the recovery band measures the context after a compaction against: the model's window and compaction settings,
 * and the context's size now. A model without a window or a context of unknown size counts as recovered.
 */
export function pacingMeasure(
	api: Parameters<typeof limitsFor>[0] &
		Parameters<typeof compactionThinking>[0] &
		SetupPick<"tools", "getActive" | "getAll">,
	ctx: Pick<FeatureContext, "model" | "getContextUsage" | "getSystemPrompt" | "sessionManager">,
): PacingMeasure {
	const model = ctx.model;
	if (!model || !(model.contextWindow > 0)) return { contextWindow: 0, settings: { reserveTokens: 0 } };
	const settings = builtInCompactionSettings(model, compactionThinking(api), limitsFor(api, model).compaction);
	const tokens = contextTokens(ctx, toolDefinitionChars(api));
	return {
		contextWindow: model.contextWindow,
		settings,
		...(tokens === undefined ? {} : { contextTokens: tokens }),
	};
}

/** Measures recovery at the next context boundary, when held contributions have entered the projection. */
export function recordRecoveredContext(
	api: Parameters<typeof pacingMeasure>[0] & SetupPick<"session", "appendEntry">,
	ctx: Parameters<typeof pacingMeasure>[1],
	recovery: { entry: SessionCompactEvent["compactionEntry"]; automatic: boolean },
	pacing: CompactionPacing,
): void {
	const measure = pacingMeasure(api, ctx);
	pacing.record({ kind: "recovery-measured", automatic: recovery.automatic }, measure);
	const after = contextTokens(ctx, toolDefinitionChars(api));
	recordCompactionNote(api, "recovery-context", "first projected context after recovery", {
		compactionId: recovery.entry.id,
		tokensBefore: recovery.entry.tokensBefore,
		...(after === undefined
			? {}
			: { estimatedTokensAfterRecovery: after, netFreedTokens: recovery.entry.tokensBefore - after }),
	});
}
