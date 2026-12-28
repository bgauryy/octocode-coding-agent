import type {
	HostChunkPayload,
	HostInputKind,
	HostReplyPayload,
	HostRequest,
} from "@octocodeai/octocode-contracts/host-ports";
import {
	commitInputBatch,
	inputCommitter,
	openAssistantStream,
	prepareProviderRequest,
	withModelUpdate,
	type AgentEventSink,
	type AgentMessage,
	type PrepareNextTurnContext,
} from "@octocodeai/octocode-agent-core";
import {
	snapshotAssistant,
	StreamDelivery,
	type AssistantMessage,
	type AssistantMessageEvent,
	type ToolResultMessage,
} from "@octocodeai/octocode-ai";
import { type PortCallContext, normalizeAssistant } from "./ports.ts";
import { clearNextSteps, fallbackAnswer, supportsNextSteps } from "./next-steps.ts";
import { inputOrigin } from "../input-origin.ts";
import type { RunState } from "./run-state.ts";

type Begin = HostReplyPayload<"turn.begin">;

/** Re-announces what the host commits: a committed message reaches the listeners as it is committed. */
function collector(run: RunState, outbox: AgentMessage[]): AgentEventSink {
	return async (event) => {
		if (event.type === "message_start") run.announced.push(event.message);
		if (event.type === "message_end") outbox.push(event.message);
		await run.emit(event);
	};
}

/**
 * `turn.prepare`: the part of a later turn that comes before `turn_start` in `runLoop`: the next turn is prepared (not
 * after an abort), the steering queued meanwhile is picked up, and the turn boundary's messages join the prepared ones.
 * What this leaves is staged for `turn.begin`, which commits it after the runtime delivered `turn_start`.
 */
export async function turnPrepare(
	run: RunState,
	request: HostRequest<"turn.prepare">,
): Promise<HostReplyPayload<"turn.prepare">> {
	clearNextSteps(run.nextSteps);
	adoptPending(run, request.pendingInput, request.kind);
	const polled = await stage(run, request.aborted === true, true);
	return polled.length > 0 ? { messages: polled } : {};
}

/**
 * `turn.begin`: the input path of one batch: the staged batch (or, on the first turn, the run's prompt and the steering
 * queued while the run started) committed through `prepareInput`, then the request prepared. The host commits into its
 * own context as the hooks expect and replies with the messages it committed; the runtime announces them.
 */
export async function turnBegin(run: RunState, request: HostRequest<"turn.begin">): Promise<Begin> {
	const { config, signal } = run;
	clearNextSteps(run.nextSteps);
	const outbox: AgentMessage[] = [];
	const collect = collector(run, outbox);
	const finish = (stop: boolean): Begin => {
		return stop ? { proceed: false, stop: { reason: "input" }, messages: outbox } : { proceed: true, messages: outbox };
	};
	let staged: Staged;
	// The first turn's prompt commit already synced the tools: an empty steering batch has nothing left to commit.
	let committedPrompt = false;
	if (request.first) {
		if (run.spec.mode === "prompt") {
			committedPrompt = true;
			const kind = run.spec.inputKind;
			const commit = inputCommitter(run.context, run.newMessages, collect, config.syncTools);
			if (await commitInputBatch({ kind, messages: run.prompts }, [], config, signal, commit, config.onInputSelected))
				return finish(true);
		}
		// `runLoop` starts by picking up steering queued while the run was starting.
		// The runtime's own queue (`PoolCommand::Steer`) arrives in `pendingInput` after the prompt: it follows the host's.
		const runtimeSteer = request.pendingInput.slice(
			request.promptCount ?? (run.spec.mode === "prompt" ? run.prompts.length : 0),
		) as AgentMessage[];
		const hostSteer = (await config.getSteeringMessages?.()) ?? [];
		run.pending = { kind: "steer", messages: runtimeSteer.length > 0 ? [...hostSteer, ...runtimeSteer] : hostSteer };
		await stage(run, request.aborted === true, false);
		staged = run.staged!;
	} else {
		staged = run.staged ?? (await restage(run, request));
		// Steering the runtime's own queue held at the boundary is committed after the host's.
		const extras = request.pendingInput.slice(staged.total) as AgentMessage[];
		if (extras.length > 0) staged = { ...staged, pending: [...staged.pending, ...extras] };
	}
	run.staged = undefined;
	run.inputSelected = staged.pending.length > 0 || run.firstTurnDrained;
	// A new user input owns the rest of the run, including if it came from another client.
	if (run.inputSelected) run.nextSteps = undefined;
	run.firstTurnDrained = false;
	const idle = request.first && committedPrompt && staged.pending.length === 0 && staged.prepared.length === 0;
	if (!idle) {
		const commit = inputCommitter(run.context, run.newMessages, collect, run.config.syncTools);
		if (
			await commitInputBatch({ kind: staged.kind, messages: staged.pending }, staged.prepared, config, signal, commit)
		)
			return finish(true);
	}
	// The request's own preparation (it may refresh the input and stop the run) belongs to this step: the stop is
	// a `turn.begin` reply, the only place the ports can say it.
	run.requestUpdate = undefined;
	if (signal.aborted) return finish(false);
	const prepared = await prepareProviderRequest(
		run.context,
		run.config,
		run.newMessages,
		collect,
		run.inputSelected,
		signal,
	);
	run.context = prepared.context;
	run.config = prepared.config;
	run.requestUpdate = prepared.update ?? undefined;
	return finish(prepared.stop);
}

type Staged = NonNullable<RunState["staged"]>;

/** A turn begun without a `turn.prepare` before it (a runtime that does not send it): prepared now. */
async function restage(run: RunState, request: HostRequest<"turn.begin">): Promise<Staged> {
	adoptPending(run, request.pendingInput, request.kind);
	await stage(run, request.aborted === true, true);
	return run.staged!;
}

/**
 * The input the runtime sends back is the host's own (it drained it at `turn.poll`): the host's objects are kept. When
 * the runtime holds more (its own queue), its messages after the boundary's are the batch.
 */
function adoptPending(run: RunState, pendingInput: readonly unknown[], kind?: HostInputKind): void {
	const held = run.pending.messages.length + run.boundaryMessages.length;
	if (pendingInput.length === held) return;
	const boundary = run.boundaryMessages.length;
	const rest = pendingInput.slice(boundary) as AgentMessage[];
	if (rest.length > 0) run.pending = { kind: kind === "initial" || !kind ? run.pending.kind : kind, messages: rest };
}

/**
 * Selects the turn's input and prepares the turn (`runLoop` before the input commit). Returns the steering this step
 * itself picked up; the batch is left in `run.staged`.
 */
async function stage(run: RunState, aborted: boolean, later: boolean): Promise<AgentMessage[]> {
	const signal = run.signal;
	let pendingMessages = run.pending.messages;
	const pendingKind = run.pending.kind;
	const boundary = run.boundaryMessages.length;
	run.pending = { kind: "steer", messages: [] };
	let preparedMessages: AgentMessage[] = [];
	let polled: AgentMessage[] = [];
	try {
		const selected = pendingMessages.length > 0;
		if (selected) run.config.onInputSelected?.({ kind: pendingKind, messages: pendingMessages });
		if (later && run.lastCompletedTurn) {
			// A run aborted during its tools goes on only to record the interruption: its next turn is not prepared.
			const update = signal.aborted || aborted ? undefined : await run.config.prepareNextTurn?.(run.lastCompletedTurn);
			if (update) {
				run.context = update.context ?? run.context;
				preparedMessages = update.messages ?? [];
				run.config = withModelUpdate(run.config, update);
			}
			if (pendingMessages.length === 0) {
				pendingMessages = (await run.config.getSteeringMessages?.()) ?? [];
				polled = pendingMessages;
			}
		}
		if (run.boundaryMessages.length > 0) {
			preparedMessages = [...preparedMessages, ...run.boundaryMessages];
			run.boundaryMessages = [];
		}
		if (!selected && pendingMessages.length)
			run.config.onInputSelected?.({ kind: pendingKind, messages: pendingMessages });
	} catch (error) {
		if (pendingMessages.length > 0) run.config.restoreQueuedMessages?.(pendingKind, pendingMessages);
		throw error;
	}
	run.staged = {
		kind: pendingKind,
		pending: pendingMessages,
		prepared: preparedMessages,
		total: boundary + pendingMessages.length,
	};
	return polled;
}

/** Stream events the runtime applies to the message it keeps: the whole message is not sent with each. */
const SLIM: ReadonlySet<AssistantMessageEvent["type"]> = new Set([
	"text_start",
	"text_delta",
	"text_end",
	"thinking_delta",
	"toolcall_delta",
	"toolcall_end",
]);

type SlimEvent = Extract<
	AssistantMessageEvent,
	{ type: "text_start" | "text_delta" | "text_end" | "thinking_delta" | "toolcall_delta" | "toolcall_end" }
>;

function isSlim(event: AssistantMessageEvent): event is SlimEvent {
	return SLIM.has(event.type);
}

/**
 * The `model.stream` chunk that forwards one provider stream event to the runtime. A delta, a text start or end and a
 * tool call's end go without their `partial`, which is the whole message so far: the runtime applies them to the
 * partial of the last other event, and the host gives the listeners the message it kept for them
 * (`snapshotAssistant`).
 */
export function modelStreamChunk(event: AssistantMessageEvent): HostChunkPayload<"model.stream"> {
	if (!isSlim(event)) return { event };
	const { partial: _partial, ...rest } = event;
	return { event: rest };
}

/**
 * `model.stream`: prepare the request, then stream the reply from the host's own messages, forwarding each stream
 * event. The runtime announces the message from the events and the reply.
 */
export async function modelStream(
	run: RunState,
	context: PortCallContext<"model.stream">,
	maxPendingUpdates?: number,
): Promise<HostReplyPayload<"model.stream">> {
	const dropped = new AbortController();
	const signal = AbortSignal.any([run.signal, context.signal, dropped.signal]);
	run.startRequest();
	const toolChoice = run.requestUpdate?.toolChoice;
	const delivery = maxPendingUpdates === undefined ? undefined : new StreamDelivery(maxPendingUpdates, signal);
	let nextStepsRaw: string | undefined;
	const slot = run.nextSteps;
	clearNextSteps(slot);
	const offer = slot && slot.active() && inputOrigin() === "terminal" && supportsNextSteps(run.config.model.api);
	const requestConfig = {
		...run.config,
		...(toolChoice && { toolChoice }),
		streamDelivery: delivery,
		...(offer && {
			nextSteps: {
				receive(raw: string) {
					nextStepsRaw = raw;
				},
			},
		}),
	};
	try {
		const { response, result } = await openAssistantStream(run.context, requestConfig, signal, run.streamFn);
		let started = false;
		for await (const event of response) {
			// The runtime takes this message's text deltas aside when nothing reads them one by one (`DeltaLaneConfig`).
			const lane = event.type === "start" && run.config.deltaLane?.active() === true;
			if (signal.aborted) break;
			const sent = context.chunk(lane ? { ...modelStreamChunk(event), lane: true } : modelStreamChunk(event));
			if (sent === false) {
				dropped.abort();
				break;
			}
			const captured = delivery?.receive(event);
			// The runtime echoes every indexed event after start, in order, or reports a skipped prefix.
			// Include full updates in the window too. Rich output can consist entirely of those.
			if (event.type === "start") {
				started = true;
			} else if (started && "contentIndex" in event) {
				const entry = { type: event.type, contentIndex: event.contentIndex };
				run.streamingDeltas.push(
					isSlim(event) ? { ...entry, message: captured ? event.partial : snapshotAssistant(event.partial) } : entry,
				);
				if (maxPendingUpdates !== undefined && run.streamingDeltas.length - run.streamingRead >= maxPendingUpdates)
					await run.waitForStreamingSpace(signal);
			}
			if (signal.aborted || event.type === "done" || event.type === "error") break;
		}
		const message: AssistantMessage = await result();
		run.streamed = message;
		const normalized = normalizeAssistant(message);
		if (offer && slot.active() && !signal.aborted) {
			if (nextStepsRaw) return { message, normalized, nextStepsRaw };
			if (nextStepsRaw === undefined) slot.fallbackAnswer = fallbackAnswer(normalized, requestConfig);
		}
		return { message, normalized };
	} catch (error) {
		dropped.abort();
		throw error;
	} finally {
		delivery?.close();
	}
}

/**
 * `turn.finish`: run `finishTurn` and report the decision. The runtime then delivers `turn_end` to the listeners (the
 * host does not) and polls the queues with `turn.poll`, so steering a listener queued while it handled `turn_end`
 * counts this turn.
 */
export async function turnFinish(
	run: RunState,
	request: HostRequest<"turn.finish">,
): Promise<HostReplyPayload<"turn.finish">> {
	const { config, signal } = run;
	const message = run.lastAssistant!;
	const toolResults: ToolResultMessage[] = request.toolCallIds.map((id) => {
		const result = run.results.get(id);
		if (!result) throw new Error(`The runtime finished a turn with a result for ${id} the host never recorded`);
		return result;
	});
	const turn: PrepareNextTurnContext = { message, toolResults, context: run.context, newMessages: run.newMessages };
	run.lastCompletedTurn = turn;
	const abortedBefore = signal.aborted;
	const decision = await config.finishTurn?.(turn, signal);
	const slot = run.nextSteps;
	if (slot) {
		if (
			!slot.active() ||
			signal.aborted ||
			decision?.action === "continue" ||
			message.stopReason !== "stop" ||
			toolResults.length
		) {
			clearNextSteps(slot);
		} else if (request.nextSteps) {
			slot.steps = request.nextSteps;
			slot.fallbackAnswer = undefined;
		}
	}
	if (message.stopReason === "error" || message.stopReason === "aborted") return { continue: false };

	// A boundary can veto continuation after a completed tool batch. A run aborted earlier, during its tools,
	// deliberately goes on: queued steering is committed and the turn ends with an aborted assistant message.
	if ((!abortedBefore && signal.aborted) || decision?.action === "end") return { continue: false };
	const boundary = decision?.action === "continue" ? (decision.messages ?? []) : [];
	if (boundary.length > 0) run.boundaryMessages = boundary;
	// A continuation decision gets one context-only turn once nothing else is queued (the runtime knows when).
	return {
		continue: true,
		...(boundary.length ? { messages: boundary } : {}),
		...(decision?.action === "continue" ? { explicit: true } : {}),
	};
}

/**
 * `turn.poll`: the steering and follow-up polls, answered from the agent's queues after `turn_end` was delivered.
 * Follow-ups are only taken when the run would otherwise stop.
 */
export async function turnPoll(
	run: RunState,
	request: HostRequest<"turn.poll">,
): Promise<HostReplyPayload<"turn.poll">> {
	const { config, signal } = run;
	const steering = (await config.getSteeringMessages?.()) ?? [];
	if (request.hasMore || steering.length > 0) {
		clearNextSteps(run.nextSteps);
		run.pending = { kind: "steer", messages: steering };
		return steering.length ? { steering } : {};
	}
	const followUps = signal.aborted ? [] : ((await config.getFollowUpMessages?.()) ?? []);
	if (followUps.length > 0) {
		clearNextSteps(run.nextSteps);
		run.pending = { kind: "followUp", messages: followUps };
		return { followUps };
	}
	return {};
}
