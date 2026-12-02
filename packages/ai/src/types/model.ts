import type {
	AnthropicMessagesCompat,
	BedrockCompat,
	GoogleCompat,
	MistralConversationsCompat,
	OpenAICompletionsCompat,
	OpenAIResponsesCompat,
} from "../providers/compat-schema.ts";
import type {
	ModelCost,
	ModelInputLimits,
	ModelInputModality,
	ModelPromptCache,
	ModelThinkingLevel,
	ThinkingLevel,
	ThinkingLevelMap,
} from "../providers/model-schema.ts";
import type { Api, ClassifierApi, ImageApi, ProviderId } from "./ids.ts";
import type { ProviderProfileId } from "./profile.ts";

export type SamplingParams = Record<string, unknown>;
export type SamplingParamsByThinkingLevel = Partial<Record<ModelThinkingLevel, SamplingParams>>;

/** Fields shared by every catalog entry, regardless of what you can do with it. */
export interface BaseModel<TApi extends string> {
	id: string;
	name: string;
	api: TApi;
	provider: ProviderId;
	baseUrl: string;
	input: ModelInputModality[];
	/** Provider input limits and cache-safe preprocessing metadata. */
	inputLimits?: ModelInputLimits;
	cost: ModelCost;
	headers?: Record<string, string>;
}

/** Chat model: usable with `stream()` and friends. */
export interface Model<TApi extends Api> extends BaseModel<TApi> {
	/**
	 * Optional: chat is the default model type, so models without `type` are chat
	 * models. Narrow mixed model lists with `isModelType()` instead of comparing
	 * `type` directly.
	 */
	type?: "chat";
	reasoning: boolean;
	/** `deprecated` when the vendor has retired the model or announced its shutdown; absent for a current model. */
	status?: "deprecated";
	/**
	 * `false` when the model has no tool calling (a local or custom model whose server rejects tool definitions):
	 * agent turns refuse it with an explanation. Unset: tools are assumed to work.
	 */
	tools?: boolean;
	/** The model reads PDF documents natively. Absent when unknown or unsupported. */
	pdfInput?: boolean;
	/**
	 * Maps Octocode thinking levels to provider/model-specific values.
	 * Missing keys use provider defaults. null marks a level as unsupported.
	 */
	thinkingLevelMap?: ThinkingLevelMap;
	/** The effort the vendor applies when a request names none. Absent when the vendor documents no default. */
	defaultEffort?: ThinkingLevel;
	/**
	 * Prompt cache lifetimes per retention tier. Unset when the provider's cache behavior is unknown. `false`: the model
	 * opts out of prompt caching on every API: requests carry no cache field and nothing plans with a cache lifetime.
	 */
	promptCache?: ModelPromptCache | false;
	contextWindow: number;
	maxTokens: number;
	/** Default sampling parameters for this model. See {@link StreamOptions.samplingParams}; per-request keys override these. */
	samplingParams?: SamplingParams;
	/** Sampling parameter overrides selected by the effective Octocode thinking level. */
	samplingParamsByThinkingLevel?: SamplingParamsByThinkingLevel;
	/**
	 * The provider profile (cache facts and request-format quirks) this model follows. Unset: detected from the provider
	 * id and host. An explicit `compat` value still wins over the profile.
	 */
	profile?: ProviderProfileId;
	/** Compatibility overrides for OpenAI-compatible APIs. If not set, auto-detected from baseUrl. */
	compat?: TApi extends "openai-completions"
		? OpenAICompletionsCompat
		: TApi extends "openai-responses" | "openresponses" | "azure-openai-responses"
			? OpenAIResponsesCompat
			: TApi extends "anthropic-messages"
				? AnthropicMessagesCompat
				: TApi extends "bedrock-converse-stream"
					? BedrockCompat
					: TApi extends "mistral-conversations"
						? MistralConversationsCompat
						: TApi extends "google-generative-ai" | "google-vertex"
							? GoogleCompat
							: never;
}

/** Image-generation model: usable with `generateImages()` only. */
export interface ImageModel<TApi extends ImageApi> extends BaseModel<TApi> {
	type: "image";
	/** Output modalities. Always includes `"image"`; `"text"` means the model can also return text blocks. */
	output: ("text" | "image")[];
}

/** Structured classifier model: usable with `classify()` only. */
export interface ClassifierModel<TApi extends ClassifierApi> extends BaseModel<TApi> {
	type: "classifier";
	contextWindow: number;
}

export interface ModelTypeMap {
	chat: Model<Api>;
	image: ImageModel<ImageApi>;
	classifier: ClassifierModel<ClassifierApi>;
}

/** What a catalog entry is for. Decides which `Models` operation accepts it. */
export type ModelType = keyof ModelTypeMap;

/** Anything a provider can list. Narrow with `isModelType()`. */
export type AnyModel = ModelTypeMap[ModelType];
