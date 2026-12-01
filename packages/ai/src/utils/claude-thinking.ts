import type { Api, Model } from "../types.ts";
import { getProviderCapabilities } from "./provider-capabilities.ts";

/** Claude 5.5's effort limits also apply when OpenCode or Copilot forwards the Messages API. */
export function withClaudeThinkingCapabilities<T extends Model<Api>>(model: T): T {
	if (
		model.api !== "anthropic-messages" ||
		!model.reasoning ||
		!getProviderCapabilities(model.provider).claudeEffortLimits
	) {
		return model;
	}
	const match = /^claude-(?:(opus|sonnet|haiku)-5[.-]5|(fable|mythos)-5(?:[.-]\d+)?)$/.exec(model.id);
	const family = match?.[1] ?? match?.[2];
	if (!family) return model;
	// Opus, Sonnet, Fable and Mythos 5.x reject disabled thinking; Haiku 5.5 accepts it. "minimal" is not an effort level.
	// https://platform.claude.com/docs/en/build-with-claude/thinking#configuring-thinking
	// https://platform.claude.com/docs/en/build-with-claude/effort
	return {
		...model,
		...(model.defaultEffort === undefined && match?.[1]
			? { defaultEffort: family === "sonnet" ? ("high" as const) : ("medium" as const) }
			: {}),
		thinkingLevelMap: {
			...model.thinkingLevelMap,
			...(family === "haiku" ? {} : { off: null }),
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: "xhigh",
			max: "max",
		},
	};
}
