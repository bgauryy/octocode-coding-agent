import { planModel, type ThinkingLevelFacts, type ThinkingLevelPlan } from "../model-planner.ts";
import type { Api, Model, ModelThinkingLevel, ThinkingLevel } from "../types.ts";
import { getCompat as getCompletionsCompat } from "../api/openai-completions/compat.ts";
import { isAnthropicClaudeModel, supportsAdaptiveThinking } from "../api/bedrock-converse-stream/model-match.ts";
import { usesGoogleThinkingLevel } from "../api/ai-sdk/google-thinking-format.ts";

/**
 * How thinking is requested: `toggle` enables or disables it, `effort` names a level, `budget` sends a token budget, `level` is Gemini's discrete
 * `thinkingLevel`, and `managed` means the provider controls reasoning without user-selectable levels.
 */
export type ThinkingControl = "none" | "toggle" | "effort" | "budget" | "level" | "managed";

export function thinkingControl(model: Model<Api>): ThinkingControl {
	if (!model.reasoning) return "none";
	switch (model.api) {
		case "anthropic-messages":
			return (model as Model<"anthropic-messages">).compat?.forceAdaptiveThinking ? "effort" : "budget";
		case "bedrock-converse-stream":
			return isAnthropicClaudeModel(model as Model<"bedrock-converse-stream">) &&
				!supportsAdaptiveThinking(model.id, model.name)
				? "budget"
				: "effort";
		case "google-generative-ai":
		case "google-vertex":
			return usesGoogleThinkingLevel(model as Model<"google-generative-ai">) ? "level" : "budget";
		case "openai-completions": {
			const compat = getCompletionsCompat(model as Model<"openai-completions">);
			const format = compat.thinkingFormat;
			const template =
				format === "baseten"
					? compat.chatTemplateArgs
					: format === "chat-template"
						? compat.chatTemplateKwargs
						: undefined;
			const variables = Object.values(template ?? {}).flatMap((value) =>
				typeof value === "object" && value !== null ? [value.$var] : [],
			);
			if (compat.thinkingTokenBudgetField || variables.includes("thinking.budget")) return "budget";
			if (format === "qwen-chat-template") return "toggle";
			if (format === "openrouter" || format === "string-thinking" || variables.includes("thinking.effort"))
				return "effort";
			if (format === "ant-ling")
				return Object.entries(model.thinkingLevelMap ?? {}).some(
					([level, value]) => level !== "off" && typeof value === "string",
				)
					? "effort"
					: "none";
			if (compat.supportsReasoningEffort) return "effort";
			if (
				variables.includes("thinking.enabled") ||
				format === "qwen" ||
				format === "deepseek" ||
				format === "zai" ||
				format === "together"
			)
				return "toggle";
			return "none";
		}
		default:
			return "effort";
	}
}

/** The Rust `thinking-level` decision for a request to think at `level`. */
function planLevel(model: Model<Api>, level: ThinkingLevel | ModelThinkingLevel): ThinkingLevelPlan {
	return planModel("thinking-level", thinkingLevelFacts(model, level));
}

export function resolveModelThinking(model: Model<Api>) {
	const control = thinkingControl(model);
	const levels = planLevel(model, "off").supported;
	return { control: levels.length ? control : ("managed" as const), levels, canDisable: levels.includes("off") };
}

/** The facts of the `thinking-level` decision (`crates/octocode-core-ai/src/policy/levels.rs`) for `level`. */
export function thinkingLevelFacts(model: Model<Api>, level: ThinkingLevel | ModelThinkingLevel): ThinkingLevelFacts {
	const noLevels = thinkingControl(model) === "none" && !Object.keys(model.samplingParamsByThinkingLevel ?? {}).length;
	return {
		reasoning: model.reasoning,
		...(model.thinkingLevelMap ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
		...(noLevels ? { noLevels: true as const } : {}),
		level,
	};
}

/**
 * The levels a model can be asked for: only `off` unless it reasons; none when its control takes no level; `xhigh` and
 * `max` only when its `thinkingLevelMap` names them.
 */
export function getSupportedThinkingLevels<TApi extends Api>(model: Model<TApi>): ModelThinkingLevel[] {
	return planLevel(model, "off").supported;
}

/**
 * The one rule that turns a requested thinking level into a level the model supports, for every adapter: the level
 * itself when supported (a `thinkingLevelMap` entry, or its absence for a plain level, is the alias), else the nearest
 * lower supported level, else the lowest supported one (never `off` for a request to think, unless nothing else is
 * supported).
 */
export function clampThinkingLevel<TApi extends Api>(
	model: Model<TApi>,
	level: ModelThinkingLevel,
): ModelThinkingLevel {
	return planLevel(model, level).level;
}

/**
 * The level a request to think at `level` is sent as. A level the model's `thinkingLevelMap` marks unsupported (`null`)
 * goes through {@link clampThinkingLevel}; any other level is sent as asked, because an adapter knows natively which
 * `xhigh` and `max` values its provider takes when the map is silent. A model whose map leaves no level to think at
 * (every level `null`) has no effort to send: the result is undefined and the adapter sends no effort field.
 */
export function effortLevel<TApi extends Api>(model: Model<TApi>, level: ThinkingLevel): ThinkingLevel | undefined {
	return planLevel(model, level).effort as ThinkingLevel | undefined;
}

/** The provider value the model's `thinkingLevelMap` gives the clamped level; undefined where the map is silent. */
export function effortValue<TApi extends Api>(model: Model<TApi>, level: ThinkingLevel): string | undefined {
	const effective = effortLevel(model, level);
	const mapped = effective ? model.thinkingLevelMap?.[effective] : undefined;
	return typeof mapped === "string" ? mapped : undefined;
}
