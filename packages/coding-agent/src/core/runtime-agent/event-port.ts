import { copyAssistantSnapshot } from "@octocodeai/octocode-ai";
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

function isJsonOmitted(value: unknown): boolean {
	return value === undefined || typeof value === "function" || typeof value === "symbol";
}

function unwrapJson(value: unknown): unknown {
	let current = value;
	if (
		current !== null &&
		typeof current === "object" &&
		typeof (current as { toJSON?: unknown }).toJSON === "function"
	) {
		current = (current as { toJSON(): unknown }).toJSON();
	}
	if (typeof current === "number" && !Number.isFinite(current)) return null;
	return current;
}

/**
 * Deep equality matching `JSON.parse(JSON.stringify(a))` vs `JSON.parse(JSON.stringify(b))` in place without
 * allocating JSON strings or cloned objects.
 */
export function equalAsJson(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	const av = unwrapJson(a);
	const bv = unwrapJson(b);
	if (av === bv) return true;
	if (av === null || bv === null || typeof av !== "object" || typeof bv !== "object") return false;

	const aIsArr = Array.isArray(av);
	const bIsArr = Array.isArray(bv);
	if (aIsArr !== bIsArr) return false;

	if (aIsArr) {
		const arrA = av as unknown[];
		const arrB = bv as unknown[];
		if (arrA.length !== arrB.length) return false;
		for (let i = 0; i < arrA.length; i++) {
			const ea = isJsonOmitted(arrA[i]) ? null : arrA[i];
			const eb = isJsonOmitted(arrB[i]) ? null : arrB[i];
			if (!equalAsJson(ea, eb)) return false;
		}
		return true;
	}

	const objA = av as Record<string, unknown>;
	const objB = bv as Record<string, unknown>;
	const keysA = Object.keys(objA);
	const keysB = Object.keys(objB);

	let countA = 0;
	for (let i = 0; i < keysA.length; i++) {
		if (!isJsonOmitted(objA[keysA[i]])) countA++;
	}
	let countB = 0;
	for (let i = 0; i < keysB.length; i++) {
		if (!isJsonOmitted(objB[keysB[i]])) countB++;
	}
	if (countA !== countB) return false;

	for (let i = 0; i < keysA.length; i++) {
		const key = keysA[i];
		const valA = objA[key];
		if (isJsonOmitted(valA)) continue;
		if (!Object.prototype.hasOwnProperty.call(objB, key)) return false;
		const valB = objB[key];
		if (isJsonOmitted(valB)) return false;
		if (!equalAsJson(valA, valB)) return false;
	}
	return true;
}

/**
 * Index of the host's own announced message the runtime's event is about, by identity or content. The runtime's copy
 * went through JSON, which drops a field the host holds as `undefined`: the host's message is compared as JSON too.
 */
function announcedIndex(run: RunState, message: AgentMessage): number {
	for (let index = run.announcedRead; index < run.announced.length; index++) {
		const held = run.announced[index];
		if (
			held &&
			(held === message ||
				(held.role === message.role && held.timestamp === message.timestamp && equalAsJson(held, message)))
		)
			return index;
	}
	return -1;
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
			if (message.role === "assistant") {
				run.lastAssistant = message;
				run.clearStreamingDeltas();
			}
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
 * event sent without `ack` (a streaming delta) is answered at once and joins the run's serial queue: the listeners
 * hear it in order, before any later event, and a listener's failure fails the run when it ends, as it fails the loop.
 * The runtime bounds the queue: every so many unacked events it sends one with `ack`, which waits here for the queue to
 * drain. An acked event waits for the queue too, so nothing overtakes a delta.
 */
export async function deliverRuntimeEvent(run: RunState, request: HostRequest<"event">): Promise<void> {
	if (!request.ack) {
		void run.enqueueEvent(() =>
			deliver(run, request).catch((error: unknown) => {
				run.listenerFailure ??= { error };
			}),
		);
		return;
	}
	// Serialize acked events on the same FIFO chain as unacked events so no concurrent unacked delta can overtake an
	// acked event while its listener awaits.
	return run.enqueueEvent(async () => {
		try {
			return await deliver(run, request);
		} catch (error) {
			// Preserve the host's error, including a listener that rejects the runtime's failure report. The wire
			// carries only its message, and a cancelled stream may settle before its reply is read. The run rethrows
			// the latest acked failure (the failure report's own), but never replaces a streaming delta's.
			if (!run.listenerFailure || run.listenerFailure.acked) run.listenerFailure = { error, acked: true };
			throw error;
		}
	});
}

/**
 * A `message_update` the runtime sent without `message`: the streaming message is its delta's `partial`. A delta the
 * host forwarded without one (`modelStreamChunk`) takes the message the host kept for it, in order.
 */
function withStreamingMessage(run: RunState, incoming: AgentEvent): AgentEvent {
	if (incoming.type !== "message_update") return incoming;
	// The deltas the runtime's lane took since its last update: their entries are dropped, nothing hears them as events.
	const { laneSkipped, ...rest } = incoming as AgentEvent & { laneSkipped?: number };
	const event = rest as AgentEvent & { type: "message_update" };
	const skipped = laneSkipped ?? 0;
	const at = run.streamingRead + skipped;
	if (!Number.isSafeInteger(skipped) || skipped < 0 || at > run.streamingDeltas.length)
		throw new Error("The runtime's lane took a delta the host did not stream");
	const update = event.assistantMessageEvent as { type: string; contentIndex?: number; partial?: AgentMessage };
	const kept = run.streamingDeltas[at];
	const matched = kept && kept.type === update.type && kept.contentIndex === update.contentIndex;
	if ((event as { message?: AgentMessage | null }).message != null || update.partial) {
		// An independent host event may include a full message without a preceding model.stream chunk.
		run.consumeStreamingDeltas(skipped + (matched && !kept.message ? 1 : 0));
		return event.message != null ? event : { ...event, message: { ...update.partial! } };
	}
	if (!matched || !kept.message)
		throw new Error(
			`The runtime sent a ${update.type} update the host did not stream (expected ${
				kept ? `${kept.type}#${kept.contentIndex ?? "?"}` : "none"
			} at ${at}/${run.streamingDeltas.length})`,
		);
	run.consumeStreamingDeltas(skipped + 1);
	return {
		...event,
		message: copyAssistantSnapshot(kept.message),
		assistantMessageEvent: { ...update, partial: kept.message } as typeof event.assistantMessageEvent,
	};
}

/**
 * An event the runtime sent without what the host already holds: a tool result's `message_end` and a finished
 * host-made tool's `tool_execution_end` name the call, a `turn_end` names its results. The host's own objects fill them.
 */
function withHostObjects(run: RunState, event: AgentEvent): AgentEvent {
	const slim = event as { toolCallId?: string; toolCallIds?: string[]; message?: unknown; result?: unknown };
	switch (event.type) {
		case "message_end": {
			if (slim.message != null || slim.toolCallId === undefined) return event;
			const message = run.startedResults.get(slim.toolCallId);
			if (!message) throw new Error(`The runtime ended a result for ${slim.toolCallId} it never started`);
			return { ...event, message };
		}
		case "tool_execution_end": {
			if (slim.result !== undefined) return event;
			const outcome = run.outcomes.get(event.toolCallId);
			if (!outcome) throw new Error(`The runtime ended ${event.toolCallId} without a result the host made`);
			return { ...event, result: outcome.result };
		}
		case "turn_end": {
			if (slim.message != null || !slim.toolCallIds) return event;
			const toolResults = slim.toolCallIds.map((id) => run.results.get(id));
			if (!run.lastAssistant || toolResults.some((result) => !result))
				throw new Error("The runtime ended a turn the host did not record");
			return { ...event, message: run.lastAssistant, toolResults } as AgentEvent;
		}
		default:
			return event;
	}
}

async function deliver(run: RunState, request: HostRequest<"event">): Promise<void> {
	const raw = request.event as AgentEvent | { type: "tool_call_discarded"; toolCallId: string };
	const event = raw.type === "tool_call_discarded" ? raw : withHostObjects(run, withStreamingMessage(run, raw));
	if (event.type === "tool_call_discarded") {
		// A call that started early and was dropped before the batch took it: its policy hears of it.
		run.reportDiscarded(event.toolCallId);
		return;
	}
	if (event.type === "message_start" || event.type === "message_end") {
		// The host announced this input message while its hook ran: listeners have seen it.
		const index = announcedIndex(run, event.message);
		if (index >= 0) {
			if (event.type === "message_end") run.finishAnnouncement(index);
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
