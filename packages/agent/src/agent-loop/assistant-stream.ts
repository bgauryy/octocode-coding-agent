import { normalizeContext } from "@octocodeai/octocode-ai";
import type { AgentContext, AgentLoopConfig, StreamFn } from "../types.ts";

/**
 * Build the request from `context` (`transformContext`, `convertToLlm`, the API key) and start the stream function.
 * `result()` is the final message with the requested thinking level recorded, whichever stream function answered.
 */
export async function openAssistantStream(
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	streamFunction: StreamFn,
) {
	// Apply context transform if configured (AgentMessage[] → AgentMessage[])
	let messages = context.messages;
	if (config.transformContext) {
		messages = await config.transformContext(messages, signal);
	}

	const llmMessages = await config.convertToLlm(messages);

	const llmContext = normalizeContext({ messages: llmMessages });

	// Resolve API key (important for expiring tokens)
	const resolvedApiKey =
		(config.getApiKey ? await config.getApiKey(config.model.provider) : undefined) || config.apiKey;

	const response = await streamFunction(config.model, llmContext, {
		...config,
		apiKey: resolvedApiKey,
		signal,
	});
	// Record the requested level, whichever stream function answered.
	const result = async () => Object.assign(await response.result(), { thinkingLevel: config.reasoning ?? "off" });
	return { response, result };
}
