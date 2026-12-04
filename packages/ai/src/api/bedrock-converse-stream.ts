import type { SimpleStreamOptions, StreamFunction } from "../types.ts";
import { streamSdk } from "./ai-sdk/stream.ts";
import { bedrockSdkMapping } from "./ai-sdk/bedrock-map.ts";
import { streamWithPlanner } from "./ai-sdk/planner-failure.ts";
import { lazyApi } from "./lazy.ts";
import { buildBaseOptions } from "./simple-options.ts";
import { applyBedrockThinkingPlan, planBedrockThinking } from "./bedrock-converse-stream/thinking-plan.ts";
import type { BedrockOptions } from "./bedrock-converse-stream/types.ts";
export type { BedrockOptions, BedrockThinkingDisplay } from "./bedrock-converse-stream/types.ts";

export const stream: StreamFunction<"bedrock-converse-stream", BedrockOptions> = (model, context, options = {}) =>
	lazyApi(async () => ({
		stream: () => streamSdk(model, context, options, bedrockSdkMapping(model, context, options)),
		streamSimple,
	})).stream(model, context, options);

export const streamSimple: StreamFunction<"bedrock-converse-stream", SimpleStreamOptions> = (model, context, options) =>
	streamWithPlanner(model, options?.signal, () => {
		const base = {
			...buildBaseOptions(model, context, options, undefined),
			toolChoice: options?.toolChoice,
		} satisfies BedrockOptions;
		return stream(
			model,
			context,
			applyBedrockThinkingPlan(base, planBedrockThinking(model, context, options, base.maxTokens)),
		);
	});
