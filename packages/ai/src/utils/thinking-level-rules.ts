import type { ModelsDevReasoningOption } from "../catalog/models-dev-types.ts";
import type { Api, Model, ThinkingLevel, ThinkingLevelMap } from "../types.ts";
import {
	claudeModel,
	deepseekVersion,
	glmVersion,
	gptVersion,
	hasModelToken,
	grokVersion,
	kimiVersion,
	versionAtLeast,
	versionIs,
} from "./model-family.ts";
import { hasProviderProfile, type ProfiledModel } from "./provider-profile.ts";

/**
 * Which effort levels a model accepts, by provider and model id. The model generator applies these rules to the
 * built-in catalog and the host applies them to models a user defines, so both agree.
 */

export type { ModelsDevReasoningOption };

const THINKING_LEVELS: readonly ThinkingLevel[] = ["minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * Converts models.dev verified effort values into Octocode's selectable thinking levels.
 * Values without an Octocode equivalent (`default` and JSON `null`) are intentionally
 * omitted.
 */
export function getEffortThinkingLevelMap(options: readonly ModelsDevReasoningOption[]): ThinkingLevelMap | undefined {
	const effortValues = options.flatMap((option) => (option.type === "effort" ? option.values : []));
	if (effortValues.length === 0) return undefined;

	const supported = new Set(effortValues);
	if (!THINKING_LEVELS.some((level) => supported.has(level)) && !supported.has("none")) return undefined;

	const map: ThinkingLevelMap = { off: supported.has("none") ? "none" : null };
	for (const level of THINKING_LEVELS) {
		map[level] = supported.has(level) ? level : null;
	}
	return map;
}

export function mergeThinkingLevelMap(model: { thinkingLevelMap?: ThinkingLevelMap }, map: ThinkingLevelMap): void {
	model.thinkingLevelMap = { ...model.thinkingLevelMap, ...map };
}

/** GPT-6 Astra (every version) and GPT-6.1+ Sol reject reasoning.effort "none"; healthcare variants follow their base. */
function rejectsGpt6EffortNone(modelId: string): boolean {
	const id = modelId.toLowerCase();
	if (/(?<![a-z0-9])gpt-6(?:\.\d+)?-astra/.test(id)) return true;
	return /(?<![a-z0-9])gpt-6(?:\.\d+)?-sol/.test(id) && versionAtLeast(gptVersion(id), 6, 1);
}

/**
 * xAI's documented effort per Grok generation: 4.3 takes none, low and medium; 4.5 treats xhigh as high, so it is not
 * offered as a separate level. Later generations follow models.dev.
 */
function applyGrokRules(model: ThinkingRuleModel): void {
	const version = grokVersion(model.id);
	if (version?.major !== 4) return;
	if (version.minor === 3) mergeThinkingLevelMap(model, { high: null, xhigh: null, max: null });
	if (version.minor === 5) mergeThinkingLevelMap(model, { xhigh: null, max: null });
}

/** GPT 5.2 and later take `xhigh`. */
function supportsOpenAiXhigh(modelId: string): boolean {
	return versionAtLeast(gptVersion(modelId), 5, 2);
}

/** GPT 5.6 and later take `max` on the OpenAI APIs and on Bedrock Converse, whose GPT path sends `reasoning.effort`. */
function supportsOpenAiMax(model: Pick<Model<Api>, "id" | "api">): boolean {
	return (
		versionAtLeast(gptVersion(model.id), 5, 6) &&
		(model.api === "openai-responses" ||
			model.api === "azure-openai-responses" ||
			model.api === "openai-completions" ||
			model.api === "bedrock-converse-stream")
	);
}

const OPENCODE_GO_GLM52_THINKING_LEVEL_MAP = {
	off: null,
	minimal: null,
	low: null,
	medium: null,
	high: "high",
	max: "max",
} as const;

/** DeepSeek's effort contract for every V4 model: low, high and max are distinct; minimal and medium alias low and high. */
const DEEPSEEK_V4_THINKING_LEVEL_MAP = {
	minimal: null,
	low: "low",
	medium: null,
	high: "high",
	max: "max",
} as const;
export const DEEPSEEK_V4_FLASH_THINKING_LEVEL_MAP = DEEPSEEK_V4_THINKING_LEVEL_MAP;
// Azure Foundry rejects DeepSeek's own max effort.
const AZURE_DEEPSEEK_V4_THINKING_LEVEL_MAP = {
	minimal: null,
	low: "low",
	medium: "medium",
	high: "high",
	xhigh: null,
	max: null,
} as const;

const ANT_LING_RING_THINKING_LEVEL_MAP = {
	off: null,
	minimal: null,
	low: null,
	medium: null,
	high: "high",
	xhigh: "xhigh",
} as const;

const OPENAI_RESPONSES_NONE_REASONING_MODELS = new Set([
	"gpt-5.1",
	"gpt-5.2",
	"gpt-5.3-codex",
	"gpt-5.4",
	"gpt-5.4-mini",
	"gpt-5.4-nano",
	"gpt-5.5",
	"gpt-5.6-sol",
	"gpt-5.6-terra",
	"gpt-5.6-luna",
	"gpt-6-sol",
	"gpt-6-luna",
]);

// Checked manually against the authenticated GitHub Copilot /models endpoint on 2026-06-15.
// Keep this to narrow corrections over models.dev metadata instead of snapshotting Copilot's catalog.
const GITHUB_COPILOT_THINKING_LEVEL_OVERRIDES: Readonly<
	Record<string, NonNullable<Model<Api>["thinkingLevelMap"]> | undefined>
> = {
	"claude-opus-4.7": { minimal: "low" },
	"claude-opus-4.8": { minimal: "low" },
	"claude-opus-5": { minimal: "low" },
	"claude-sonnet-4.6": { minimal: "low", max: "max" },
};

/** The model fields the rules read. */
export type ThinkingRuleModel = Pick<
	Model<Api>,
	"id" | "provider" | "api" | "reasoning" | "thinkingLevelMap" | "compat"
> &
	Pick<ProfiledModel, "baseUrl" | "profile">;

/** Merges every rule that matches `model` into its `thinkingLevelMap`, keeping levels a rule does not name. */
export function applyThinkingLevelRules(model: ThinkingRuleModel): void {
	if ((model.api === "openai-responses" || model.api === "azure-openai-responses") && model.id.startsWith("gpt-5")) {
		mergeThinkingLevelMap(model, { off: null });
	}
	if (
		versionAtLeast(gptVersion(model.id), 6) &&
		(model.api === "openai-responses" || model.api === "azure-openai-responses")
	) {
		mergeThinkingLevelMap(model, {
			// GPT-6 takes low through max and reasoning.effort "none", except the Astra line and the 6.1+ Sol line,
			// which reject it (OpenAI reasoning guide).
			off: rejectsGpt6EffortNone(model.id) ? null : "none",
			minimal: null,
			low: "low",
			medium: "medium",
			high: "high",
			xhigh: "xhigh",
			max: "max",
		});
	}
	if (model.provider === "github-copilot" && model.id.startsWith("gpt-5")) {
		mergeThinkingLevelMap(model, { minimal: "low" });
	}
	if (
		model.api === "openai-responses" &&
		hasProviderProfile(model, "openai") &&
		OPENAI_RESPONSES_NONE_REASONING_MODELS.has(model.id)
	) {
		mergeThinkingLevelMap(model, { off: "none" });
	}
	// xAI models without verified effort options must not send the undocumented
	// "none"/"minimal" efforts.
	if (hasProviderProfile(model, "xai") && model.api === "openai-responses" && model.thinkingLevelMap === undefined) {
		mergeThinkingLevelMap(model, { off: null, minimal: null });
	}
	if (supportsOpenAiXhigh(model.id)) {
		mergeThinkingLevelMap(model, { xhigh: "xhigh" });
	}
	applyGrokRules(model);
	if (supportsOpenAiMax(model)) {
		mergeThinkingLevelMap(model, { max: "max" });
	}
	if (hasProviderProfile(model, "openai") && model.id === "gpt-5.5") {
		mergeThinkingLevelMap(model, { minimal: null });
	}
	if (model.id.endsWith("gpt-5.5-pro")) {
		mergeThinkingLevelMap(model, { off: null, minimal: null, low: null });
	}
	// Anthropic adaptive-thinking effort support (per Anthropic adaptive thinking docs):
	// - "max" is available on all adaptive-thinking Claude models.
	// - "xhigh" is only available on Opus 4.7/4.8/5, Sonnet 5, Haiku 5.5, and Fable 5.
	const claude = claudeModel(model.id);
	if (claude?.tier === "opus" || claude?.tier === "sonnet") {
		if (versionAtLeast(claude, 4, 6)) mergeThinkingLevelMap(model, { max: "max" });
	}
	if (
		(claude?.tier === "opus" && versionAtLeast(claude, 4, 7)) ||
		((claude?.tier === "sonnet" || claude?.tier === "haiku") && versionAtLeast(claude, 5))
	) {
		mergeThinkingLevelMap(model, { xhigh: "xhigh", max: "max" });
	}
	if ((claude?.tier === "fable" || claude?.tier === "mythos") && versionAtLeast(claude, 5)) {
		mergeThinkingLevelMap(model, { off: null, xhigh: "xhigh", max: "max" });
	}
	if (
		model.api === "openai-completions" &&
		hasModelToken(model.id, "deepseek-v4") &&
		model.thinkingLevelMap === undefined
	) {
		mergeThinkingLevelMap(
			model,
			hasProviderProfile(model, "openrouter")
				? { ...DEEPSEEK_V4_THINKING_LEVEL_MAP, xhigh: "xhigh", max: null }
				: model.provider === "azure"
					? AZURE_DEEPSEEK_V4_THINKING_LEVEL_MAP
					: model.provider === "cloudflare-workers-ai"
						? { ...DEEPSEEK_V4_THINKING_LEVEL_MAP, off: "none" }
						: DEEPSEEK_V4_THINKING_LEVEL_MAP,
		);
	}
	if ((model.provider === "opencode" || model.provider === "opencode-go") && deepseekVersion(model.id)?.major === 4) {
		// OpenCode relays DeepSeek's effort contract, where low is distinct; its listing omits low, the API accepts it.
		mergeThinkingLevelMap(model, { low: "low" });
	}
	if (hasProviderProfile(model, "groq") && model.id === "qwen/qwen3.6-27b") {
		mergeThinkingLevelMap(model, { minimal: null, low: null, medium: null, high: "default" });
	}
	if (versionIs(kimiVersion(model.id), 2, 7) && hasModelToken(model.id, "code")) {
		// Kimi K2.7 Code is always-thinking on every provider that relays it: Moonshot and Alibaba reject
		// `thinking: { type: "disabled" }`, and omitting the parameter keeps the enabled default.
		mergeThinkingLevelMap(model, { off: null });
	}
	if (hasProviderProfile(model, "openrouter") && model.id.startsWith("inception/mercury-2")) {
		// Mercury 2 in instant mode (reasoning_effort: "none") disables tool calling.
		// Mark "off" unsupported so the openai-completions provider omits the reasoning param
		// instead of defaulting to {reasoning:{effort:"none"}} (see openai-completions.ts:575).
		// Octocode's low/medium/high pass through verbatim; OpenRouter normalizes to Mercury's vocabulary.
		mergeThinkingLevelMap(model, { off: null });
	}
	if (hasProviderProfile(model, "openrouter") && versionIs(glmVersion(model.id), 5, 2)) {
		mergeThinkingLevelMap(model, { xhigh: "xhigh" });
	}
	if (model.provider === "fireworks") {
		if (model.api === "anthropic-messages" && (model as Model<"anthropic-messages">).compat?.forceAdaptiveThinking) {
			// Qwen Max currently advertises only a toggle. Prefer upstream effort
			// metadata once available instead of replacing it with this fallback.
			if (model.id === "accounts/fireworks/models/qwen3p8-max" && !model.thinkingLevelMap) {
				model.thinkingLevelMap = getEffortThinkingLevelMap([{ type: "effort", values: ["low", "medium", "xhigh"] }]);
			}
			if (model.id === "accounts/fireworks/models/qwen3p8-2p4t-a95b") {
				// The 2.4T alias omits the verified toggle in models.dev.
				mergeThinkingLevelMap(model, { off: "none" });
			}
			if (hasModelToken(model.id, "deepseek-v4-pro")) {
				mergeThinkingLevelMap(model, { low: "low" });
			}
		}
		if (hasModelToken(model.id, "glm-5p2")) {
			// GLM 5.2 and its fast router support off/high/max. Fireworks maps low
			// and medium to high, so do not expose those aliases as distinct levels.
			mergeThinkingLevelMap(model, { off: "none", minimal: null, low: null, medium: null, max: "max" });
		}
		if (hasModelToken(model.id, "kimi-k3")) {
			// Fireworks maps medium to high on both APIs; do not expose it as a distinct level.
			mergeThinkingLevelMap(model, { medium: null });
		}
	}
	if (model.provider === "opencode-go" && versionIs(glmVersion(model.id), 5, 2)) {
		mergeThinkingLevelMap(model, OPENCODE_GO_GLM52_THINKING_LEVEL_MAP);
	}
	if (model.provider === "opencode-go" && kimiVersion(model.id)?.major === 2) {
		// OpenCode Go exposes Kimi K2 thinking as on/off, not distinct effort tiers.
		mergeThinkingLevelMap(model, { minimal: null, low: null, medium: null });
	}
	if (model.provider === "opencode" && model.id === "grok-build-0.1") {
		// OpenCode Zen Grok Build reasons by default but rejects explicit reasoningEffort.
		mergeThinkingLevelMap(model, { off: null, minimal: null, low: null, medium: null });
	}
	if (hasProviderProfile(model, "ant-ling") && model.reasoning) {
		// Ring reasons by default. Only high/xhigh have documented explicit effort controls.
		mergeThinkingLevelMap(model, ANT_LING_RING_THINKING_LEVEL_MAP);
	}
	if (model.provider === "github-copilot") {
		const override = GITHUB_COPILOT_THINKING_LEVEL_OVERRIDES[model.id];
		if (override) {
			mergeThinkingLevelMap(model, override);
		}
	}
}

/**
 * The effort map the rules give a model that has none, or undefined when no rule matches or the model does not
 * reason. A map the model already has is the caller's to keep.
 */
export function inferThinkingLevelMap(model: ThinkingRuleModel): ThinkingLevelMap | undefined {
	if (!model.reasoning || model.thinkingLevelMap !== undefined) return undefined;
	const probe: ThinkingRuleModel = { ...model };
	applyThinkingLevelRules(probe);
	return probe.thinkingLevelMap;
}
