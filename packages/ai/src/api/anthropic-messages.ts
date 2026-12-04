import type { SimpleStreamOptions, StreamFunction } from "../types.ts";
import { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { getCurrentTools, resolveTranscript } from "../utils/transcript.ts";
import { failStreamTask } from "./lazy.ts";
import { streamSdk } from "./ai-sdk/stream.ts";
import { appendAssistantMessageDiagnostic } from "../utils/diagnostics.ts";
import { hasStrictToolDowngrade } from "./anthropic-messages/strict-tool-downgrades.ts";
import { anthropicStrictFetch } from "./ai-sdk/anthropic-request.ts";
import { copilotDynamicHeadersFor } from "./github-copilot-headers.ts";
import { anthropicBetaHeader } from "./ai-sdk/anthropic-headers.ts";
import { anthropicSdkInput } from "./ai-sdk/anthropic-input.ts";
import { getAnthropicCompat } from "./anthropic-messages/compat.ts";
import { assertRequestAuth, getAnthropicFederation } from "./anthropic-messages/federation.ts";
import { applyAnthropicThinkingPlan, planAnthropicThinking } from "./anthropic-messages/plan.ts";
import { buildBaseOptions } from "./simple-options.ts";
import type { AnthropicOptions } from "./anthropic-messages/types.ts";

export type { AnthropicEffort, AnthropicOptions, AnthropicThinkingDisplay } from "./anthropic-messages/types.ts";

export const stream: StreamFunction<"anthropic-messages", AnthropicOptions> = (model, context, requestOptions = {}) => {
	const events = new AssistantMessageEventStream();
	const run = async () => {
		const normalized = resolveTranscript(context, getAnthropicCompat(model).supportsMidConvoSystemMessages);
		const options = {
			...requestOptions,
			headers: {
				...copilotDynamicHeadersFor(model.provider, normalized.messages),
				...requestOptions.headers,
				"anthropic-beta": anthropicBetaHeader(model, normalized, requestOptions),
			},
		};
		const mapping = anthropicSdkInput(
			model,
			normalized,
			options,
			hasStrictToolDowngrade(model, getCurrentTools(normalized.messages)),
		);
		const strict: { message?: string } = {};
		const fetch = anthropicStrictFetch(model, normalized, options, strict, mapping.finalizeRequest);
		for await (const event of streamSdk(model, normalized, { ...options, fetch }, mapping)) {
			if (strict.message) {
				const output = event.type === "done" ? event.message : event.type === "error" ? event.error : event.partial;
				appendAssistantMessageDiagnostic(output, {
					type: "anthropic_strict_tools_fallback",
					timestamp: Date.now(),
					error: { message: strict.message },
					details: { reason: "strict_tool_limits_exceeded" },
				});
				strict.message = undefined;
			}
			events.push(event);
		}
		events.end();
	};
	run().catch((error: unknown) => failStreamTask(events, model, error, requestOptions.signal));
	return events;
};

export const streamSimple: StreamFunction<"anthropic-messages", SimpleStreamOptions> = (model, context, options) => {
	if (!getAnthropicFederation(model, options?.apiKey, options?.headers, options?.env))
		assertRequestAuth(model.provider, options?.apiKey, { ...model.headers, ...options?.headers });
	const base = {
		...buildBaseOptions(model, context, options, options?.apiKey),
		toolChoice: options?.toolChoice,
	} satisfies AnthropicOptions;
	return stream(
		model,
		context,
		applyAnthropicThinkingPlan(base, planAnthropicThinking(model, context, options, base.maxTokens)),
	);
};
