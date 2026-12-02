import { normalizeContext } from "@octocodeai/octocode-ai";
import type { AgentMessage } from "@octocodeai/octocode-agent-core";
import type { SimpleStreamOptions, SystemMessage, Tool } from "@octocodeai/octocode-ai";
import type { AgentSession } from "../../../core/agent-session.ts";
import type { HostPortHandler } from "../../../core/rust-core/host-ports.ts";
import { normalizeAssistant, promptOf } from "./convert.ts";

/** What a hosted run declared at its start: the leading system message the session built, kept for its sections. */
export interface StartedPrompt {
	system: SystemMessage | undefined;
}

/**
 * The leading system message of a request. The session's own message (its named sections and full tool definitions)
 * is reused while the runtime sends the prompt it was given, so the request has the cache layout a process child's
 * has; a prompt the runtime changed becomes plain text, and a tool the session does not know is declared as sent.
 */
function leadingSystem(
	started: StartedPrompt,
	systemPrompt: string,
	tools: readonly { name: string; description: string; parameters: unknown }[],
): SystemMessage {
	const known = new Map((started.system?.toolsAdded ?? []).map((tool) => [tool.name, tool]));
	const toolsAdded = tools.map((tool) => known.get(tool.name) ?? ({ ...tool } as unknown as Tool));
	if (started.system && promptOf(started.system) === systemPrompt) {
		return { ...started.system, toolsAdded, timestamp: started.system.timestamp };
	}
	return { role: "system", content: systemPrompt, toolsAdded, timestamp: started.system?.timestamp ?? Date.now() };
}

/**
 * `model.stream`: the request the session would make for these messages. They go through the session's own steps (the
 * `context` hooks, `convertToLlm`, the request options: cache policy, thinking level, timeouts, credential renewal and
 * cooldowns inside the model runtime's stream function), and each event goes back as a chunk. The reply is the final
 * message untouched and the part the runtime decides on, with usage and cost.
 */
export function modelStream(session: AgentSession, started: StartedPrompt): HostPortHandler<"model.stream"> {
	return async (request, ctx) => {
		const { agent } = session;
		const model = session.modelRuntime.getModel(request.model.provider, request.model.id);
		if (!model) throw new Error(`Unknown model ${request.model.provider}/${request.model.id}`);
		const conversation = request.messages as AgentMessage[];
		// Tools and hooks of this run read the conversation from the session, as in a process child.
		agent.state.messages = conversation.filter((message) => message.role !== "system");
		const system = leadingSystem(started, request.systemPrompt, request.tools);
		const messages = [system as AgentMessage, ...agent.state.messages];
		const transformed = agent.transformContext ? await agent.transformContext(messages, ctx.signal) : messages;
		const context = normalizeContext({ messages: await agent.convertToLlm(transformed) });
		const { thinking, maxTokens, promptCacheKey, cacheRetention, toolChoice } = request.options;
		const options = {
			reasoning: thinking === undefined || thinking === "off" ? undefined : thinking,
			sessionId: agent.sessionId,
			onPayload: agent.onPayload,
			onResponse: agent.onResponse,
			onProviderStreamEvent: agent.onProviderStreamEvent,
			transport: agent.transport,
			thinkingBudgets: agent.thinkingBudgets,
			maxRetryDelayMs: agent.maxRetryDelayMs,
			apiKey: agent.getApiKey ? await agent.getApiKey(model.provider) : undefined,
			signal: ctx.signal,
			...(maxTokens === undefined ? {} : { maxTokens }),
			...(promptCacheKey === undefined ? {} : { promptCacheKey }),
			...(cacheRetention === undefined ? {} : { cacheRetention }),
			...(toolChoice === undefined ? {} : { toolChoice }),
		} as SimpleStreamOptions;
		const stream = await agent.streamFunction(model, context, options);
		for await (const event of stream) ctx.chunk({ event });
		const message = Object.assign(await stream.result(), { thinkingLevel: thinking ?? "off" });
		return { message, normalized: normalizeAssistant(message) };
	};
}
