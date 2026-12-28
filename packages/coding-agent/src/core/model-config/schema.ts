import { ProviderCompatSchema } from "@octocodeai/octocode-ai/providers/compat-schema";
import {
	ModelCostSchema,
	ModelInputLimitsSchema,
	ModelInputModalitySchema,
	ModelPromptCacheSchema,
	ProviderProfileSchema,
	ThinkingLevelMapSchema,
} from "@octocodeai/octocode-ai/providers/model-schema";
import { type Static, Type } from "typebox";
import { compileLazily } from "../../utils/compile-lazily.ts";
import { CachePreferenceProperties } from "../cache-preferences-schema.ts";
import { ModelFlagProperties } from "./model-flags.ts";
import { ProviderCredentialProperties } from "./credentials.ts";
import {
	HeadersSchema,
	ModelFieldDescriptions,
	RateGroupSchema,
	RequestsPerMinuteSchema,
	RequestsPerMinuteSharedSchema,
	SamplingParamsByThinkingLevelSchema,
	SamplingParamsFieldSchema,
	TokensPerMinuteSchema,
} from "./schema-parts.ts";
import type { ModelsJsonFieldNames } from "./warnings.ts";
const ModelDefinitionSchema = Type.Object({
	...ModelFlagProperties,
	id: Type.String({ minLength: 1, description: "Model ID sent to the API." }),
	name: Type.Optional(Type.String({ minLength: 1, description: ModelFieldDescriptions.name })),
	api: Type.Optional(Type.String({ minLength: 1, description: "Overrides the provider api." })),
	baseUrl: Type.Optional(Type.String({ minLength: 1, description: "Overrides the provider baseUrl." })),
	reasoning: Type.Optional(Type.Boolean({ default: false, description: ModelFieldDescriptions.reasoning })),
	thinkingLevelMap: Type.Optional(ThinkingLevelMapSchema),
	input: Type.Optional(
		Type.Array(ModelInputModalitySchema, { default: ["text"], description: ModelFieldDescriptions.input }),
	),
	inputLimits: Type.Optional(ModelInputLimitsSchema),
	cost: Type.Optional(ModelCostSchema),
	promptCache: Type.Optional(ModelPromptCacheSchema),
	contextWindow: Type.Optional(
		Type.Number({ exclusiveMinimum: 0, default: 128000, description: ModelFieldDescriptions.contextWindow }),
	),
	maxTokens: Type.Optional(
		Type.Number({ exclusiveMinimum: 0, default: 16384, description: ModelFieldDescriptions.maxTokens }),
	),
	samplingParams: Type.Optional(SamplingParamsFieldSchema),
	samplingParamsByThinkingLevel: Type.Optional(SamplingParamsByThinkingLevelSchema),
	headers: Type.Optional(HeadersSchema),
	compat: Type.Optional(ProviderCompatSchema),
	requestsPerMinute: Type.Optional(RequestsPerMinuteSchema),
	requestsPerMinuteShared: Type.Optional(RequestsPerMinuteSharedSchema),
	rateGroup: Type.Optional(RateGroupSchema),
	tokensPerMinute: Type.Optional(TokensPerMinuteSchema),
});

const ModelOverrideSchema = Type.Object({
	...ModelFlagProperties,
	name: Type.Optional(Type.String({ minLength: 1, description: ModelFieldDescriptions.name })),
	reasoning: Type.Optional(Type.Boolean({ description: ModelFieldDescriptions.reasoning })),
	thinkingLevelMap: Type.Optional(ThinkingLevelMapSchema),
	input: Type.Optional(Type.Array(ModelInputModalitySchema, { description: ModelFieldDescriptions.input })),
	inputLimits: Type.Optional(ModelInputLimitsSchema),
	cost: Type.Optional(Type.Partial(ModelCostSchema)),
	promptCache: Type.Optional(ModelPromptCacheSchema),
	contextWindow: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: ModelFieldDescriptions.contextWindow })),
	maxTokens: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: ModelFieldDescriptions.maxTokens })),
	samplingParams: Type.Optional(SamplingParamsFieldSchema),
	samplingParamsByThinkingLevel: Type.Optional(SamplingParamsByThinkingLevelSchema),
	headers: Type.Optional(HeadersSchema),
	compat: Type.Optional(ProviderCompatSchema),
	requestsPerMinute: Type.Optional(RequestsPerMinuteSchema),
	requestsPerMinuteShared: Type.Optional(RequestsPerMinuteSharedSchema),
	rateGroup: Type.Optional(RateGroupSchema),
	tokensPerMinute: Type.Optional(TokensPerMinuteSchema),
});

/** Model fields a provider sets once for all its models; a model's own entry or override wins. */
const ProviderDefaultsSchema = Type.Object(
	{
		reasoning: Type.Optional(Type.Boolean({ description: ModelFieldDescriptions.reasoning })),
		thinkingLevelMap: Type.Optional(ThinkingLevelMapSchema),
		input: Type.Optional(Type.Array(ModelInputModalitySchema, { description: ModelFieldDescriptions.input })),
		inputLimits: Type.Optional(ModelInputLimitsSchema),
		cost: Type.Optional(ModelCostSchema),
		promptCache: Type.Optional(ModelPromptCacheSchema),
		contextWindow: Type.Optional(
			Type.Number({ exclusiveMinimum: 0, description: ModelFieldDescriptions.contextWindow }),
		),
		maxTokens: Type.Optional(Type.Number({ exclusiveMinimum: 0, description: ModelFieldDescriptions.maxTokens })),
		samplingParams: Type.Optional(SamplingParamsFieldSchema),
		samplingParamsByThinkingLevel: Type.Optional(SamplingParamsByThinkingLevelSchema),
		compat: Type.Optional(ProviderCompatSchema),
	},
	{
		description:
			"Fields applied to every model of this provider, built-in and custom. A model's own field wins, then its modelOverrides entry, then these defaults, then built-in model data.",
	},
);

const ProviderConfigSchema = Type.Object({
	...CachePreferenceProperties,
	name: Type.Optional(Type.String({ minLength: 1, description: "Display name." })),
	baseUrl: Type.Optional(
		Type.String({ minLength: 1, description: "API base URL. Also applies to the provider's built-in models." }),
	),
	apiKey: Type.Optional(
		Type.String({
			minLength: 1,
			description:
				'Literal key, "$NAME" environment interpolation, "!command" output (the command runs on first use, not at startup), or "keychain:<name>" (the system keychain entry of service octocode, account <name>).',
		}),
	),
	...ProviderCredentialProperties,
	api: Type.Optional(
		Type.String({
			minLength: 1,
			description:
				'API for the provider\'s models, such as "openai-completions", "openai-responses", "anthropic-messages", or "google-generative-ai".',
		}),
	),
	headers: Type.Optional(HeadersSchema),
	compat: Type.Optional(ProviderCompatSchema),
	requestsPerMinute: Type.Optional(RequestsPerMinuteSchema),
	requestsPerMinuteShared: Type.Optional(RequestsPerMinuteSharedSchema),
	rateGroup: Type.Optional(RateGroupSchema),
	tokensPerMinute: Type.Optional(TokensPerMinuteSchema),
	profile: Type.Optional(ProviderProfileSchema),
	defaults: Type.Optional(ProviderDefaultsSchema),
	authHeader: Type.Optional(
		Type.Boolean({ default: false, description: "Whether to send the resolved API key as Authorization: Bearer." }),
	),
	models: Type.Optional(Type.Array(ModelDefinitionSchema)),
	modelOverrides: Type.Optional(Type.Record(Type.String(), ModelOverrideSchema)),
});

// Files may use compact notation. The runtime sees only the canonical provider type.
const FileProviderSchema = Type.Object({
	...ProviderConfigSchema.properties,
	host: Type.Optional(
		Type.String({
			minLength: 1,
			description: "Alias for baseUrl. Supply the full API root including any version path.",
		}),
	),
	models: Type.Optional(
		Type.Union(
			[
				Type.Array(Type.Union([ModelDefinitionSchema, Type.String({ minLength: 1 })])),
				Type.Record(Type.String({ minLength: 1 }), Type.Omit(ModelDefinitionSchema, ["id"])),
			],
			{ description: "Model IDs, model objects, or an object keyed by model ID." },
		),
	),
});

export const ModelsConfigSchema = Type.Object({
	$schema: Type.Optional(Type.String()),
	providers: Type.Record(Type.String(), FileProviderSchema),
});

/** Entry schemas rendered into docs/models-configuration.md. */
export const ModelsJsonSchemas = {
	provider: FileProviderSchema,
	model: ModelDefinitionSchema,
	modelOverride: ModelOverrideSchema,
	defaults: ProviderDefaultsSchema,
};

/** The models.json validator, shared with the `/providers` editor (`provider-templates/models-file.ts`). */
export const modelsConfigValidator = compileLazily(
	Type.Object({ ...ModelsConfigSchema.properties, providers: Type.Record(Type.String(), ProviderConfigSchema) }),
);

/** Validator for a single provider entry, allowing valid sibling providers to load when one provider fails validation. */
export const providerConfigValidator = compileLazily(ProviderConfigSchema);

export const FIELD_NAMES: ModelsJsonFieldNames = {
	root: Object.keys(ModelsConfigSchema.properties),
	provider: Object.keys(ProviderConfigSchema.properties),
	model: Object.keys(ModelDefinitionSchema.properties),
	modelOverride: Object.keys(ModelOverrideSchema.properties),
};

export type ModelsJsonModel = Static<typeof ModelDefinitionSchema>;
export type ModelsJsonModelOverride = Static<typeof ModelOverrideSchema>;
export type ModelsJsonProvider = Static<typeof ProviderConfigSchema>;
export type ModelsJsonProviderDefaults = Static<typeof ProviderDefaultsSchema>;
