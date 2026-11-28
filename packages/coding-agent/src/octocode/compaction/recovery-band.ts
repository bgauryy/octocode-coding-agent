import { recordCompactionNote } from "./record.ts";
import type { FeatureContext, SetupPick, SessionCompactEvent } from "../../core/features/index.ts";
import { autoCompactAt, compactionThinking } from "../shared/tokens.ts";
import { limitsFor } from "./limits.ts";
import { contextTokens, recoveredBelowBand, toolDefinitionChars, type ThrashBreaker } from "./pacing.ts";

/**
 * Whether the context after a compaction sits within the recovery band of the model's trigger. A model without a window
 * or a context of unknown size counts as recovered: the check then refuses nothing.
 */
export function leftInRecoveryBand(
	api: Parameters<typeof limitsFor>[0] &
		Parameters<typeof compactionThinking>[0] &
		SetupPick<"tools", "getActive" | "getAll">,
	ctx: Pick<FeatureContext, "model" | "getContextUsage" | "getSystemPrompt" | "sessionManager">,
): boolean {
	const model = ctx.model;
	if (!model || !(model.contextWindow > 0)) return true;
	const trigger = autoCompactAt(model, compactionThinking(api), limitsFor(api, model).compaction);
	return recoveredBelowBand(contextTokens(ctx, toolDefinitionChars(api)), trigger);
}

/** Measures recovery at the next context boundary, when held contributions have entered the projection. */
export function recordRecoveredContext(
	api: Parameters<typeof leftInRecoveryBand>[0] & SetupPick<"session", "appendEntry">,
	ctx: Parameters<typeof leftInRecoveryBand>[1],
	recovery: { entry: SessionCompactEvent["compactionEntry"]; automatic: boolean },
	thrash: ThrashBreaker,
): void {
	const after = contextTokens(ctx, toolDefinitionChars(api));
	if (recovery.automatic) thrash.recoveryMeasured(leftInRecoveryBand(api, ctx));
	recordCompactionNote(api, "recovery-context", "first projected context after recovery", {
		compactionId: recovery.entry.id,
		tokensBefore: recovery.entry.tokensBefore,
		...(after === undefined
			? {}
			: { estimatedTokensAfterRecovery: after, netFreedTokens: recovery.entry.tokensBefore - after }),
	});
}
