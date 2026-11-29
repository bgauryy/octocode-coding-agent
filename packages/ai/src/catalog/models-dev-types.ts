/**
 * The models.dev listing shapes (https://models.dev, MIT) that Octocode reads. Declared here rather than imported from
 * `@opencode-ai/models`, so the published declarations of this package resolve without that package installed.
 */

/** Any JSON-serializable value. */
export type ModelsDevJsonValue =
	| string
	| number
	| boolean
	| null
	| { [key: string]: ModelsDevJsonValue }
	| ModelsDevJsonValue[];

/** Effort values a model's `effort` option accepts; `null` means reasoning can be disabled explicitly. */
export type ModelsDevReasoningEffort =
	| null
	| "none"
	| "minimal"
	| "low"
	| "medium"
	| "high"
	| "xhigh"
	| "max"
	| "default";

/** How reasoning can be configured for a model: a toggle, a named effort or a token budget. */
export type ModelsDevReasoningOption =
	| { type: "toggle" }
	| { type: "effort"; values: ModelsDevReasoningEffort[] }
	| { type: "budget_tokens"; min?: number; max?: number };

/** Price in USD per million tokens. */
export interface ModelsDevPrice {
	input: number;
	output: number;
	reasoning?: number;
	cache_read?: number;
	cache_write?: number;
	input_audio?: number;
	output_audio?: number;
}

/** A model's price, with the context-size tiers that change it. */
export interface ModelsDevModelCost extends ModelsDevPrice {
	/** @deprecated models.dev keeps it for older readers; `tiers` holds the exact threshold. */
	context_over_200k?: ModelsDevPrice;
	tiers?: (ModelsDevPrice & { tier: { type: "context"; size: number } })[];
}

export type ModelsDevModality = "text" | "audio" | "image" | "video" | "pdf";

/** A model as one provider offers it, with that provider's price and limits. */
export interface ModelsDevSdkModel {
	id: string;
	canonical_model_id?: string;
	type?: "chat" | "image" | "video" | "embedding" | "reranking" | "decision" | "transcription" | "speech" | "realtime";
	name: string;
	description: string;
	family?: string;
	attachment: boolean;
	reasoning: boolean;
	reasoning_options?: ModelsDevReasoningOption[];
	tool_call: boolean;
	interleaved?: true | { field: "reasoning_content" | "reasoning_details" };
	structured_output?: boolean;
	temperature?: boolean;
	knowledge?: string;
	release_date: string;
	last_updated: string;
	modalities: { input: ModelsDevModality[]; output: ModelsDevModality[] };
	open_weights: boolean;
	limit: { context: number; input?: number; output: number };
	/** Absent means generally available. */
	status?: "alpha" | "beta" | "deprecated";
	experimental?: {
		modes?: Record<
			string,
			{
				cost?: ModelsDevPrice;
				provider?: { body?: Record<string, ModelsDevJsonValue>; headers?: Record<string, string> };
			}
		>;
	};
	provider?: {
		npm?: string;
		api?: string;
		shape?: "responses" | "completions";
		body?: Record<string, ModelsDevJsonValue>;
		headers?: Record<string, string>;
	};
	/** Absent when the model has no published price (subscription-only). */
	cost?: ModelsDevModelCost;
}
