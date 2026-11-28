import { CHARS_PER_TOKEN, charsToTokens } from "@octocodeai/octocode-ai/utils/estimate";
import { estimateProjectedContextTokens } from "../../core/compaction/tokens.ts";
import type { CompactionThinking } from "../../core/compaction/settings.ts";
import type { FeatureContext, SetupPick } from "../../core/features/index.ts";
import { autoCompactAt } from "../shared/tokens.ts";
import { identityRecoveryText } from "../subagents/identity-reminder.ts";
import { limitsFor } from "./limits.ts";

type RestoreContext = Pick<FeatureContext, "sessionManager"> &
	Partial<Pick<FeatureContext, "model" | "getContextUsage">>;

/** One remaining-context calculation for all optional recovery, including messages held until the turn ends. */
export function restorationBudget(
	api: SetupPick<"settings", "get">,
	ctx: RestoreContext,
	cap: number,
	thinking?: CompactionThinking,
): number {
	if (!ctx.model || !Number.isFinite(ctx.model.contextWindow) || ctx.model.contextWindow <= 0) return cap;
	const branch = ctx.sessionManager.getBranch();
	const usage = ctx.getContextUsage?.();
	const tokens = estimateProjectedContextTokens(ctx.sessionManager.buildSessionProjection(), branch).tokens;
	const threshold =
		usage?.compactionThreshold ?? autoCompactAt(ctx.model, thinking, limitsFor(api, ctx.model).compaction);
	// The child identity handler follows optional restoration. Reserve its complete contract before spending on excerpts.
	const identity = charsToTokens(identityRecoveryText(branch).length);
	return Math.min(
		cap,
		Math.max(0, Math.floor((threshold - tokens - (usage?.pendingTokens ?? 0) - identity) * CHARS_PER_TOKEN)),
	);
}
