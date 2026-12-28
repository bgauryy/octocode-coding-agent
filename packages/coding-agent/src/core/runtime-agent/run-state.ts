import type {
	AgentContext,
	AgentEventSink,
	AgentLoopConfig,
	AgentMessage,
	AgentRequestUpdate,
	AgentToolCallOutcome,
	PrepareNextTurnContext,
	PreparedToolCall,
	StreamFn,
} from "@octocodeai/octocode-agent-core";
import { getDefaultStreamFn } from "@octocodeai/octocode-agent-core";
import type { AssistantMessage, AssistantMessageEvent, ToolResultMessage } from "@octocodeai/octocode-ai";
import type { HostReplyPayload } from "@octocodeai/octocode-contracts/host-ports";
import type { NextStepsSlot } from "./next-steps.ts";
import type { RuntimeRunSpec } from "./ports.ts";

/** A call that passed preparation and waits for the runtime to execute it. */
export interface PreparedEntry {
	prepared: PreparedToolCall;
	/** The message the hooks saw when the call was prepared (a snapshot of the partial message for an early call). */
	assistantMessage: AssistantMessage;
	early: boolean;
	/** Resolved once the runtime reached the call (its `tool_execution_start` was delivered). */
	attach: () => void;
	attached: Promise<void>;
}

/**
 * What one run keeps on the host between ports: the loop's local variables (`runLoop` in `agent-loop.ts`), because the
 * host owns the canonical messages and the hooks work on them by identity. The runtime keeps only the sequencing and
 * sends every agent event back, which the host mirrors into `context` and `newMessages`.
 */
export class RunState {
	context: AgentContext;
	config: AgentLoopConfig;
	readonly newMessages: AgentMessage[] = [];
	lastCompletedTurn?: PrepareNextTurnContext;
	/** Messages a turn boundary asked to add before the next request. */
	boundaryMessages: AgentMessage[] = [];
	/** Input the last `turn.poll` reported, taken by the next `turn.prepare`. */
	pending: { kind: "steer" | "followUp"; messages: AgentMessage[] } = { kind: "steer", messages: [] };
	firstTurnDrained: boolean;
	inputSelected = false;
	/** The assistant message the host streamed last (the runtime echoes a copy of it in its events). */
	streamed?: AssistantMessage;
	/** The last assistant message the run recorded, made by the host or by the runtime. */
	lastAssistant?: AssistantMessage;
	/** The partial assistant message at the end of `context.messages` while a message streams. */
	partialInContext = false;
	/**
	 * Each outstanding update occupies one slot until its runtime echo or a lane skip. Only slim events
	 * need a saved message. A full update already carries its message through the port.
	 */
	readonly streamingDeltas: Array<
		{ type: AssistantMessageEvent["type"]; contentIndex: number; message?: AssistantMessage } | undefined
	> = [];
	/** Index of the next entry of `streamingDeltas` to hand out; taken entries are cleared, not shifted off. */
	streamingRead = 0;
	/**
	 * Input messages the host committed and announced to listeners itself, while its input hook ran (a committed
	 * prefix is visible at once and kept when the hook is interrupted). The runtime announces them again from the
	 * `turn.begin` reply; those events are matched back by content and not delivered twice.
	 */
	readonly announced: (AgentMessage | undefined)[] = [];
	announcedRead = 0;

	/** Runtime echoes normally arrive in commit order. Release messages without moving the remaining batch. */
	finishAnnouncement(index: number): void {
		this.announced[index] = undefined;
		while (this.announcedRead < this.announced.length && !this.announced[this.announcedRead]) this.announcedRead++;
		if (this.announcedRead === this.announced.length) {
			this.announced.length = 0;
			this.announcedRead = 0;
		}
	}
	/** The request update the last `turn.begin` prepared for the request that follows. */
	requestUpdate?: AgentRequestUpdate;
	/**
	 * The batch `turn.prepare` selected for the turn that follows, committed by its `turn.begin` after the runtime
	 * delivered `turn_start`. `total` counts the leading messages of the runtime's input it accounts for (the turn
	 * boundary's, then the pending batch); later ones are what the runtime's own queue added.
	 */
	staged?: { kind: "steer" | "followUp"; pending: AgentMessage[]; prepared: AgentMessage[]; total: number };
	/** What the run's `agent_end` returned unread (host-shaped): messages a reply drained that no poll read. */
	unreadSteering: AgentMessage[] = [];
	unreadFollowUps: AgentMessage[] = [];
	readonly prepared = new Map<string, PreparedEntry>();
	readonly outcomes = new Map<string, AgentToolCallOutcome>();
	readonly results = new Map<string, ToolResultMessage>();
	/** The result messages the listeners saw start, by call id: the runtime's `message_end` copy is replaced by them. */
	readonly startedResults = new Map<string, ToolResultMessage>();
	/** Early calls that ended in preparation, answered again from here when their batch asks. */
	readonly earlyBlocked = new Map<string, HostReplyPayload<"tool.prepare">>();
	/** Calls the runtime reached in its batch (their `tool_execution_start` was delivered). */
	readonly consumed = new Set<string>();
	/** Early calls reported discarded to the host's policy, once each. */
	readonly discardReported = new Set<string>();
	/** Early calls whose policy never saw them (withdrawn before `beforeToolCall`): their discard is not reported. */
	readonly withdrawn = new Set<string>();
	/** Early calls actually observed by beforeToolCall; a cancelled preparation may never reach that hook. */
	readonly earlyPolicySeen = new Set<string>();
	/** The unacked events not yet delivered to the listeners, serially: each step settles, so the chain never rejects. */
	private eventChain: Promise<void> = Promise.resolve();

	/** Delivers `step` after every event queued before it and returns its settlement without poisoning later steps. */
	enqueueEvent<T = void>(step: () => Promise<T>): Promise<T> {
		const next = this.eventChain.then(step);
		this.eventChain = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	/** Resolves once every event queued so far has been delivered. */
	drainEvents(): Promise<void> {
		return this.eventChain;
	}

	/** A listener's original error, preserved across the runtime wire, including a failed failure-report delivery. */
	listenerFailure?: { error: unknown; acked?: true };
	readonly streamFn: StreamFn;

	nextSteps?: NextStepsSlot;
	readonly spec: RuntimeRunSpec;
	readonly prompts: AgentMessage[];
	readonly signal: AbortSignal;
	readonly emit: AgentEventSink;

	constructor(
		spec: RuntimeRunSpec,
		prompts: AgentMessage[],
		context: AgentContext,
		config: AgentLoopConfig,
		streamFn: StreamFn | undefined,
		signal: AbortSignal,
		emit: AgentEventSink,
	) {
		this.spec = spec;
		this.prompts = prompts;
		this.signal = signal;
		this.emit = emit;
		this.streamFn = streamFn ?? getDefaultStreamFn();
		this.context = { ...context, messages: [...context.messages] };
		this.config = config;
		this.firstTurnDrained = spec.inputKind !== "initial" && prompts.length > 0;
	}

	/** An early call the runtime dropped before its batch reached it: its policy hears of it once. */
	reportDiscarded(toolCallId: string): void {
		if (
			this.consumed.has(toolCallId) ||
			this.withdrawn.has(toolCallId) ||
			this.discardReported.has(toolCallId) ||
			!this.earlyPolicySeen.has(toolCallId)
		)
			return;
		this.discardReported.add(toolCallId);
		this.config.earlyStart?.onDiscarded?.(toolCallId);
	}

	private resumeStream?: () => void;

	/** One producer per request. An aborted call still returns its provider's final partial. */
	async waitForStreamingSpace(signal: AbortSignal): Promise<void> {
		if (signal.aborted) return;
		await new Promise<void>((resolve) => {
			const resume = () => {
				signal.removeEventListener("abort", resume);
				this.resumeStream = undefined;
				resolve();
			};
			this.resumeStream = resume;
			signal.addEventListener("abort", resume, { once: true });
		});
	}

	/** Consume a validated prefix, releasing references immediately, without shifting on every delta. */
	consumeStreamingDeltas(count: number): void {
		if (!count) return;
		const end = this.streamingRead + count;
		if (end === this.streamingDeltas.length) {
			this.clearStreamingDeltas();
			return;
		}
		this.streamingDeltas.fill(undefined, this.streamingRead, end);
		this.streamingRead = end;
		if (end >= 1024 && end * 2 >= this.streamingDeltas.length) {
			this.streamingDeltas.splice(0, end);
			this.streamingRead = 0;
		}
		this.resumeStream?.();
	}

	/** Drop consumed snapshots and any trailing updates absorbed by the Rust delta lane. */
	clearStreamingDeltas(): void {
		this.streamingDeltas.length = 0;
		this.streamingRead = 0;
		this.resumeStream?.();
	}

	/** A request starts: forget what belonged to the previous assistant message's calls. */
	startRequest(): void {
		this.clearStreamingDeltas();
		this.streamed = undefined;
		this.startedResults.clear();
		this.prepared.clear();
		this.outcomes.clear();
		this.results.clear();
		this.earlyBlocked.clear();
		this.consumed.clear();
		this.discardReported.clear();
		this.withdrawn.clear();
		this.earlyPolicySeen.clear();
	}
}
