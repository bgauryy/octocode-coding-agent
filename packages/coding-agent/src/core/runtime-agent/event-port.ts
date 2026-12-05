import { isDeepStrictEqual } from "node:util";
import type { HostRequest } from "@octocodeai/octocode-contracts/host-ports";
import type { AgentEvent, AgentMessage, AgentToolResult } from "@octocodeai/octocode-agent-core";
import type { RunState } from "./run-state.ts";

/** The host's own object for a message the runtime announced a copy of, when the host made it. */
function canonical(run: RunState, message: AgentMessage): AgentMessage {
	// A result's `message_start` object is the one listeners may have added to (nested calls, usage): it is the result.
	if (message.role === "toolResult") return run.startedResults.get(message.toolCallId) ?? message;
	const streamed = run.streamed;
	if (
		message.role === "assistant" &&
		streamed &&
		streamed.timestamp === message.timestamp &&
		streamed.stopReason === message.stopReason
	) {
		return streamed;
	}
	return message;
}

/**
 * Index of the host's own announced message the runtime's event is about, by identity or content. The runtime's copy
 * went through JSON, which drops a field the host holds as `undefined`: the host's message is compared as JSON too.
 */
function announcedIndex(run: RunState, message: AgentMessage): number {
	return run.announced.findIndex(
		(held) =>
			held === message ||
			(held.role === message.role &&
				held.timestamp === message.timestamp &&
				isDeepStrictEqual(JSON.parse(JSON.stringify(held)), message)),
	);
}

/** Keep the run's context and recorded messages as the loop keeps them: a streaming message is its last element. */
function mirror(run: RunState, event: AgentEvent): AgentEvent {
	switch (event.type) {
		case "message_start":
		case "message_update": {
			if (event.type === "message_start" && event.message.role === "toolResult")
				run.startedResults.set(event.message.toolCallId, event.message);
			if (event.message.role !== "assistant") return event;
			const { messages } = run.context;
			if (run.partialInContext) messages[messages.length - 1] = event.message;
			else {
				messages.push(event.message);
				run.partialInContext = true;
			}
			return event;
		}
		case "message_end": {
			const message = canonical(run, event.message);
			if (message.role === "toolResult") run.startedResults.delete(message.toolCallId);
			const { messages } = run.context;
			if (run.partialInContext && message.role === "assistant") {
				messages[messages.length - 1] = message;
				run.partialInContext = false;
			} else if (!messages.includes(message)) messages.push(message);
			if (!run.newMessages.includes(message)) run.newMessages.push(message);
			if (message.role === "assistant") run.lastAssistant = message;
			if (message.role === "toolResult") run.results.set(message.toolCallId, message);
			return message === event.message ? event : { ...event, message };
		}
		case "turn_end": {
			// The turn's own message and results: the session finds their persisted entries, and knows which turn
			// `finishTurn` already saw, by identity.
			const last = run.lastAssistant;
			const message =
				last && event.message.role === "assistant" && last.timestamp === event.message.timestamp ? last : event.message;
			const toolResults = event.toolResults.map((result) => run.results.get(result.toolCallId) ?? result);
			return { ...event, message, toolResults };
		}
		case "tool_execution_end": {
			if (!run.outcomes.has(event.toolCallId)) {
				// A call the runtime ended itself (aborted before it ran): record it as the batch saw it.
				const toolCall = run.lastAssistant?.content.find(
					(block) => block.type === "toolCall" && block.id === event.toolCallId,
				);
				if (toolCall?.type === "toolCall") {
					run.outcomes.set(event.toolCallId, {
						toolCall,
						result: event.result as AgentToolResult<any>,
						isError: event.isError,
					});
				}
			}
			return event;
		}
		case "agent_end": {
			// Every message of the run passed through here, so the host's list is the run's. What the runtime drained
			// from a reply and never read is kept to go back into the queues when the run ends.
			const { unreadSteering, unreadFollowUps } = event as {
				unreadSteering?: AgentMessage[];
				unreadFollowUps?: AgentMessage[];
			};
			run.unreadSteering = unreadSteering ?? [];
			run.unreadFollowUps = unreadFollowUps ?? [];
			return { type: "agent_end", messages: run.newMessages };
		}
		default:
			return event;
	}
}

/**
 * `event`: an agent event the runtime sequences; delivered to the agent's listeners after the host mirrors it. An
 * event sent without `ack` (a streaming delta after a cancel) is answered at once: the runtime does not wait for the
 * listeners, and a listener's failure then fails the run when it ends, as it fails the loop.
 */
export async function deliverRuntimeEvent(run: RunState, request: HostRequest<"event">): Promise<void> {
	if (request.ack) {
		try {
			return await deliver(run, request);
		} catch (error) {
			// Preserve the host's error, including a listener that rejects the runtime's failure report. The wire
			// carries only its message, and a cancelled stream may settle before its reply is read.
			run.listenerFailure = { error };
			throw error;
		}
	}
	void deliver(run, request).catch((error: unknown) => {
		run.listenerFailure ??= { error };
	});
}

/**
 * A `message_update` the runtime sent without `message`: the streaming message is its delta's `partial`. A delta the
 * host forwarded without one (`modelStreamChunk`) takes the message the host kept for it, in order.
 */
function withStreamingMessage(run: RunState, event: AgentEvent): AgentEvent {
	if (event.type !== "message_update" || (event as { message?: AgentMessage | null }).message != null) return event;
	const update = event.assistantMessageEvent as { type: string; contentIndex?: number; partial?: AgentMessage };
	if (update.partial) return { ...event, message: { ...update.partial } };
	const kept = run.streamingDeltas.shift();
	if (
		!kept ||
		kept.event.type !== update.type ||
		(kept.event as { contentIndex?: number }).contentIndex !== update.contentIndex
	)
		throw new Error(`The runtime sent a ${update.type} update the host did not stream`);
	return {
		...event,
		message: { ...kept.message },
		assistantMessageEvent: { ...update, partial: kept.message } as typeof event.assistantMessageEvent,
	};
}

async function deliver(run: RunState, request: HostRequest<"event">): Promise<void> {
	const raw = request.event as AgentEvent | { type: "tool_call_discarded"; toolCallId: string };
	const event = raw.type === "tool_call_discarded" ? raw : withStreamingMessage(run, raw);
	if (event.type === "tool_call_discarded") {
		// A call that started early and was dropped before the batch took it: its policy hears of it.
		run.reportDiscarded(event.toolCallId);
		return;
	}
	if (event.type === "message_start" || event.type === "message_end") {
		// The host announced this input message while its hook ran: listeners have seen it.
		const index = announcedIndex(run, event.message);
		if (index >= 0) {
			if (event.type === "message_end") run.announced.splice(index, 1);
			return;
		}
	}
	if (event.type === "tool_execution_start") {
		run.consumed.add(event.toolCallId);
		const entry = run.prepared.get(event.toolCallId);
		try {
			await run.emit(mirror(run, event));
		} finally {
			entry?.attach();
		}
		return;
	}
	if (event.type === "tool_execution_update") {
		// A listener failing on an update costs neither the tool's result nor the run: it is reported.
		try {
			await run.emit(event);
		} catch (error) {
			const report = run.config.onListenerError ?? ((message: string) => process.stderr.write(`${message}\n`));
			report(`Tool update listener error (${event.toolName}): ${String(error)}`, error);
		}
		return;
	}
	await run.emit(mirror(run, event));
}
