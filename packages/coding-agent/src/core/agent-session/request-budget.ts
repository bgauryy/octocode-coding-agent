/**
 * Context-window token estimation, automatic-compaction threshold checks, and live prompt-option
 * assembly shared by the session's input, request, and next-turn agent hooks (`agent-hooks.ts`).
 */

import type { ThinkingLevel } from "@octocodeai/octocode-agent-core";
import type { Model } from "@octocodeai/octocode-ai/compat";
import {
	estimateLeafContextTokens,
	estimateUndeclaredToolTokens,
	exceedsContextWindow,
	shouldStopForCompaction,
} from "../compaction/index.ts";
import type { SummaryFocus } from "../compaction/summary-focus.ts";
import type { ReadonlySessionProjection } from "../session-manager.ts";
import { normalizeBuildSystemPromptOptions } from "../system-prompt.ts";
import { compactedSinceLastResponse, compactionCancelledForRequest } from "./compaction-check.ts";
import type { SessionInternals } from "./host.ts";
import type { SessionToolLoadout } from "./tool-loadout.ts";

export interface RequestBudgetHost extends Pick<SessionInternals, "session" | "run"> {
	readonly tools: SessionToolLoadout;
}

/** The compaction a feature asked for before this request, taken once (`FeatureContext.requestBoundaryCompaction`). */
export function takeBoundary(host: Pick<RequestBudgetHost, "run">): { focus?: SummaryFocus } | undefined {
	const boundary = host.run.boundaryCompaction;
	host.run.boundaryCompaction = undefined;
	return boundary;
}

/**
 * Estimated tokens of a request to `model` built from `projection`, counting the tools it will declare that it does
 * not yet, at the model's tokenizer ratio.
 */
export function requestTokens(
	host: RequestBudgetHost,
	projection: ReadonlySessionProjection,
	model: Model<any>,
): number {
	const { session } = host;
	return (
		estimateLeafContextTokens(projection, session.sessionManager, model).tokens +
		estimateUndeclaredToolTokens(projection.messages, session.agent.state.tools, host.tools.hiddenDeclarations(), model)
	);
}

/**
 * Throws when the compaction that ran for this request found nothing it keeps can fit, and the context is still larger
 * than `model`'s whole window: such a request can only be refused, so the run ends with what the user can do instead.
 */
export function assertFitsWindow(host: RequestBudgetHost, model: Model<any>): void {
	if (!host.run.windowUnfit || !(model.contextWindow > 0)) return;
	const tokens = requestTokens(host, host.session.sessionManager.readSessionProjection(), model);
	const limit = Math.min(model.contextWindow, model.inputLimits?.maxInputTokens ?? Infinity);
	if (tokens <= limit) return;
	throw new Error(
		`The context is about ${tokens.toLocaleString("en-US")} tokens, more than ${model.id}'s ` +
			`${limit.toLocaleString("en-US")}-token ${limit < model.contextWindow ? "input limit" : "window"}, and compaction could not make it fit: ` +
			host.run.windowUnfit,
	);
}

/**
 * Whether the request built from `projection`, the current session projection, compacts first: past the compaction
 * threshold of `model` at `thinking` (default: the session's routed or selected level). At most one compaction per
 * request: after one since the latest response, only a request that would not fit the window at all compacts again.
 */
export function needsCompaction(
	host: RequestBudgetHost,
	model: Model<any>,
	projection: ReadonlySessionProjection,
	thinking?: ThinkingLevel,
	estimate = () => requestTokens(host, projection, model),
): boolean {
	if (model.contextWindow <= 0) return false;
	const { session } = host;
	if (compactionCancelledForRequest(host.run, session.sessionManager)) return false;
	const tokens = estimate();
	const settings = session.settingsManager.getCompactionSettings(
		model,
		thinking ?? session.routedModel?.thinkingLevel ?? session.thinkingLevel,
	);
	return compactedSinceLastResponse(projection, session.sessionManager)
		? exceedsContextWindow(tokens, model.contextWindow, settings, model.maxTokens)
		: shouldStopForCompaction(tokens, model.contextWindow, settings);
}

export function currentTurnPromptOptions(host: Pick<RequestBudgetHost, "session" | "tools">) {
	const { session, tools } = host;
	const runOptions = tools.runSystemPromptOptions ?? tools.baseSystemPromptOptions;
	return normalizeBuildSystemPromptOptions({
		...runOptions,
		selectedTools: session.getActiveToolNames(),
		toolSnippets: {
			...tools.baseSystemPromptOptions.toolSnippets,
			...runOptions.toolSnippets,
		},
		toolGuidelines: {
			...tools.baseSystemPromptOptions.toolGuidelines,
			...runOptions.toolGuidelines,
		},
	});
}
