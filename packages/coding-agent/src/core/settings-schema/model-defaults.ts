import { ModelThinkingLevelSchema } from "@octocodeai/octocode-ai/providers/model-schema";
import { Type } from "typebox";
import { SETTINGS_DEFAULTS } from "../settings-defaults.ts";

const ContextBudgetSchema = Type.Union([Type.Integer({ minimum: 8192 }), Type.Literal("full")]);

export const ModelDefaultsSettingsProperties = {
	defaultProvider: Type.Optional(Type.String()),
	defaultModel: Type.Optional(Type.String()),
	providerModels: Type.Optional(
		Type.Record(Type.String(), Type.String(), {
			description:
				'Default model id per provider, e.g. { "anthropic": "claude-opus-5-5" }. Used when defaultModel is unset or its provider is not connected; precedes the built-in per-provider defaults. With neither defaultModel nor defaultProvider set, a provider a subscription pays for (a subscription sign-in or a coding plan) starts the session before one billed per token.',
		}),
	),
	defaultThinkingLevel: Type.Optional(ModelThinkingLevelSchema),
	modelThinkingLevels: Type.Optional(
		Type.Record(Type.String(), ModelThinkingLevelSchema, {
			description: 'Per-model default thinking level overrides keyed by "provider/modelId".',
		}),
	),
	contextBudget: Type.Optional(
		Type.Union([Type.Integer({ minimum: 8192 }), Type.Literal("full")], {
			description:
				'Working context per session in tokens, capped at 90% of the model\'s capacity; "full" uses the whole capacity. /context or /context-window overrides it for one session.',
			default: SETTINGS_DEFAULTS.contextBudget,
		}),
	),
	modelContextBudgets: Type.Optional(
		Type.Record(Type.String(), ContextBudgetSchema, {
			description: 'Per-model working context overrides keyed by "provider/modelId"; precedes contextBudget.',
		}),
	),
} as const;
