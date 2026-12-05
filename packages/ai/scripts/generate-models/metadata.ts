import type { AnyModel, Api, Model, ModelPromptCache } from "../../src/types.ts";

/** Prompt-cache lifetimes and minimum size, and image input limits. */

// Keep the generated default no less restrictive than coding-agent's historical
// image preprocessing. Provider limits can narrow this profile, but unknown
// providers retain the cache-safe 2000px / 4.5 MiB behavior.
const DEFAULT_IMAGE_RESIZE = {
	maxWidth: 2000,
	maxHeight: 2000,
	maxBytes: 4.5 * 1024 * 1024,
	jpegQuality: 80,
} as const;

// Anthropic ephemeral entries have a hard five-minute lifetime; `ttl: "1h"`
// extends it to one hour. Only direct Anthropic is annotated so cache warming
// does not assume equivalent behavior through proxies.
// https://docs.anthropic.com/en/docs/build-with-claude/prompt-caching
const ANTHROPIC_PROMPT_CACHE: ModelPromptCache = { short: 300, long: 3600 };

/**
 * The minimum prompt size, in tokens, below which a provider never caches, for the models whose vendor documents it
 * (matched also on Bedrock, Vertex and gateway ids, whose versions may use dots):
 * - Anthropic: 512 for Opus 5, Fable 5 and 5.1, Mythos 5 and 5.1 and the 5.5 family; 2048 for Opus 4.7, Mythos Preview
 *   and the Haiku 3 line; 4096 for Opus 4.5, Opus 4.6 and Haiku 4.5. Bedrock ids get Anthropic's table by assumption.
 * - Google: 4096 for Gemini 3 and 4, 2048 for Gemini 2.5.
 * Models that match none document no minimum: readers apply their own default.
 */
const MINIMUM_CACHEABLE_TOKENS: Array<[RegExp, number]> = [
	[/claude-(opus-5|fable-5|mythos-5|(opus|sonnet|haiku)-5[-.]5)/i, 512],
	[/claude-(opus-4[-.][56]|haiku-4[-.]5)/i, 4096],
	[/claude-(mythos-preview|opus-4[-.]7|3([-.]5)?-haiku|haiku-3)/i, 2048],
	[/gemini-[34](?:$|[.-])/i, 4096],
	[/gemini-2\.5(?:$|[.-])/i, 2048],
];

export function promptCacheMinTokens(modelId: string): number | undefined {
	return MINIMUM_CACHEABLE_TOKENS.find(([pattern]) => pattern.test(modelId))?.[1];
}

export function applyPromptCacheMetadata(model: Model<Api>): void {
	if (model.provider === "anthropic" && model.api === "anthropic-messages") {
		model.promptCache = ANTHROPIC_PROMPT_CACHE;
	}
	// Do not add OpenAI lifetimes yet. Before enabling warming for explicit
	// OpenAI caches, re-evaluate it using observed expiry, replay, and billing
	// behavior; a documented TTL alone does not establish full cache loss.
	const minTokens = promptCacheMinTokens(model.id);
	if (minTokens !== undefined && model.promptCache !== false) model.promptCache = { ...model.promptCache, minTokens };
}

export function applyImageInputMetadata(model: AnyModel): void {
	if (!model.input.includes("image")) return;

	const providerLimits: AnyModel["inputLimits"] =
		model.provider === "anthropic"
			? {
					maxRequestBytes: 32 * 1024 * 1024,
					images: { maxPerRequest: model.type !== "image" && model.contextWindow === 200000 ? 100 : 600 },
				}
			: model.provider === "amazon-bedrock"
				? { images: { maxPerMessage: 20 } }
				: model.provider === "openai"
					? { maxRequestBytes: 512 * 1024 * 1024, images: { maxPerRequest: 1500 } }
					: model.provider === "google"
						? { maxRequestBytes: 20 * 1024 * 1024, images: { maxPerRequest: 3600 } }
						: undefined;
	const configuredImages = model.inputLimits?.images;
	model.inputLimits = {
		...providerLimits,
		...model.inputLimits,
		images: {
			...providerLimits?.images,
			...configuredImages,
			resize: { ...DEFAULT_IMAGE_RESIZE, ...configuredImages?.resize },
		},
	};
}
