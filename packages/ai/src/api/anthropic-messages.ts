import type { AssistantMessage, SimpleStreamOptions, StreamFunction } from "../types.ts";
import { AssistantMessageEventStream } from "../utils/event-stream.ts";
import { getCurrentTools, resolveTranscript } from "../utils/transcript.ts";
import { failStreamTask } from "./lazy.ts";
import { streamSdk } from "./ai-sdk/stream.ts";
import { appendAssistantMessageDiagnostic } from "../utils/diagnostics.ts";
import { hasStrictToolDowngrade } from "./anthropic-messages/strict-tool-downgrades.ts";
import { AnthropicNextSteps } from "./ai-sdk/anthropic-next-steps.ts";
import { anthropicStrictFetch, type StrictFallback } from "./ai-sdk/anthropic-request.ts";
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
		const strict: StrictFallback = {};
		const fetch = anthropicStrictFetch(model, normalized, options, strict, mapping.finalizeRequest);
		const reportFallback = (output: AssistantMessage) => {
			if (strict.message) {
				appendAssistantMessageDiagnostic(output, {
					type: "anthropic_strict_tools_fallback",
					timestamp: Date.now(),
					error: { message: strict.message },
					details: { reason: "strict_tool_limits_exceeded" },
				});
				strict.message = undefined;
			}
		};
		// Stamp the provider output before any per-event snapshots, including a failure before the first part.
		for await (const event of streamSdk(
			model,
			normalized,
			{ ...options, fetch },
			{
				...mapping,
				augmentRequest(body) {
					mapping.augmentRequest?.(body);
					if (options.nextSteps)
						strict.nextSteps = AnthropicNextSteps.attach(body, options, getCurrentTools(normalized.messages));
				},
				onPart(part, output, stream) {
					reportFallback(output);
					return mapping.onPart?.(part, output, stream) ?? false;
				},
				finalizeOutput(output) {
					reportFallback(output);
					mapping.finalizeOutput?.(output);
				},
			},
		)) {
			if (event.type === "done" && !options.signal?.aborted) strict.nextSteps?.publish(event.message, options);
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
		...(options?.nextSteps && { nextSteps: options.nextSteps }),
	} satisfies AnthropicOptions;
	return stream(
		model,
		context,
		applyAnthropicThinkingPlan(base, planAnthropicThinking(model, context, options, base.maxTokens)),
	);
};
