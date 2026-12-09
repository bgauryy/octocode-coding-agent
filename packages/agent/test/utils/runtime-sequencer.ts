/**
 * TEST DOUBLE of the Rust runtime's loop. It sequences a run the way `agent-loop.ts` does, but only through the
 * port calls the runtime makes (`turn.prepare`, `turn.begin`, `model.stream`, `tool.prepare`, `tool.execute`,
 * `turn.finish`, `turn.poll`, `event`),
 * keeping no message objects of the host's: it makes the events and the messages the contract gives the runtime
 * (every agent event, tool result messages, the aborted assistant message). It stands in for the runtime until the Rust
 * loop serves the turn ports; it is not part of the product.
 */
import type { AssistantMessageEvent } from "@octocodeai/octocode-ai";
import type { AgentEvent, AgentToolCall } from "../../src/index.ts";
import type {
	AgentRuntime,
	RuntimePortHandlers,
	RuntimePortName,
	RuntimeRunSpec,
} from "../../../coding-agent/src/core/runtime-agent/index.ts";

import { EarlyDriver } from "./runtime-sequencer-early.ts";
import { ToolBatches } from "./runtime-sequencer-batch.ts";
import { runFailureMessage } from "../../src/agent/run-failure.ts";

export type Handler<P extends RuntimePortName> = RuntimePortHandlers[P];
export type Req<P extends RuntimePortName> = Parameters<Handler<P>>[0];
export type Rep<P extends RuntimePortName> = Awaited<ReturnType<Handler<P>>>;
export type { ToolResult } from "./runtime-sequencer-batch.ts";

/** Every port call a sequencer made, in order, for tests that pin the call order. */
export interface PortCallLog {
	port: RuntimePortName;
	request: unknown;
}

export function createInMemorySequencer(log: PortCallLog[] = []): AgentRuntime {
	return {
		async run(spec, handlers, signal) {
			const sequencer = new Sequencer(spec, handlers, signal, log);
			try {
				await sequencer.run();
			} catch (error) {
				// Mirror Rust's terminal reporting; the host no longer supplies a second error sequence.
				try {
					await sequencer.endWithFailure(error);
				} catch {
					// The port retained a listener's original error, including a rejected failure report.
				}
				throw error;
			}
		},
	};
}

export class Sequencer {
	readonly spec: RuntimeRunSpec;
	private readonly handlers: RuntimePortHandlers;
	readonly signal: AbortSignal;
	private readonly log: PortCallLog[];
	private readonly tools: ToolBatches;
	private ended = false;

	constructor(spec: RuntimeRunSpec, handlers: RuntimePortHandlers, signal: AbortSignal, log: PortCallLog[]) {
		this.spec = spec;
		this.handlers = handlers;
		this.signal = signal;
		this.log = log;
		this.tools = new ToolBatches(this);
	}

	call<P extends RuntimePortName>(
		port: P,
		request: Req<P>,
		options: { signal?: AbortSignal; chunk?: (payload: any) => void } = {},
	): Promise<Rep<P>> {
		this.log.push({ port, request });
		const handler = this.handlers[port] as (r: Req<P>, c: unknown) => Promise<Rep<P>>;
		return handler(request, { signal: options.signal ?? this.signal, chunk: options.chunk ?? (() => {}) });
	}

	event(event: AgentEvent): Promise<unknown> {
		if (event.type === "agent_end") this.ended = true;
		return this.call("event", { event, ack: true });
	}

	async endWithFailure(error: unknown): Promise<void> {
		if (this.ended) return;
		const message = runFailureMessage(this.spec.model, error, this.signal.aborted);
		await this.event({ type: "message_start", message });
		await this.event({ type: "message_end", message });
		await this.event({ type: "turn_end", message, toolResults: [] });
		await this.event({ type: "agent_end", messages: [message] });
	}

	private async end(): Promise<void> {
		await this.event({ type: "agent_end", messages: [] });
	}

	async run(): Promise<void> {
		await this.event({ type: "agent_start" });
		await this.event({ type: "turn_start" });
		let turn = 1;
		let first = true;
		let pendingInput: unknown[] =
			this.spec.mode === "prompt" ? Array.from({ length: this.spec.promptCount }, () => ({})) : [];
		let kind: "initial" | "steer" | "followUp" | undefined =
			this.spec.mode === "prompt" ? this.spec.inputKind : undefined;
		// What the turn boundary and the polls left for the next turn.
		let selected = pendingInput.length > 0;
		while (true) {
			const aborted = this.signal.aborted;
			if (!first) {
				// A later turn is prepared, then starts, then commits its input.
				const prepared = await this.call("turn.prepare", {
					turn,
					pendingInput,
					...(kind ? { kind } : {}),
					...(aborted ? { aborted: true } : {}),
				});
				if (!selected) pendingInput = pendingInput.concat(prepared.messages ?? []);
				await this.event({ type: "turn_start" });
			}
			const begin = await this.call("turn.begin", {
				turn,
				first,
				pendingInput,
				...(kind ? { kind } : {}),
				...(aborted ? { aborted: true } : {}),
			});
			first = false;
			// What the host committed is announced.
			for (const message of (begin.messages ?? []) as any[]) {
				await this.event({ type: "message_start", message });
				await this.event({ type: "message_end", message });
			}
			if (!begin.proceed || begin.stop) return this.end();
			const { finish, abortedBefore } = await this.turn(turn);
			if (!finish.continue || this.tools.halted || (!abortedBefore && this.signal.aborted)) return this.end();
			turn += 1;
			// The polls come after `turn_end` was delivered.
			const boundary = finish.messages ?? [];
			const hasMore = this.tools.hasMore || boundary.length > 0;
			const polled = await this.call("turn.poll", { turn: turn - 1, hasMore });
			const steering = polled.steering ?? [];
			pendingInput = boundary.concat(steering);
			selected = steering.length > 0;
			kind = "steer";
			let explicit = finish.explicit === true && !hasMore && !selected;
			if (!hasMore && !selected) {
				const followUps = this.signal.aborted ? [] : (polled.followUps ?? []);
				if (followUps.length > 0) {
					pendingInput = followUps;
					selected = true;
					kind = "followUp";
					explicit = false;
				}
			}
			if (!(explicit || hasMore || selected)) return this.end();
		}
	}

	/** One request and its tool batch, then `turn.finish` and `turn_end` (the polls come after). */
	private async turn(turn: number) {
		const early = this.spec.earlyStart && !this.signal.aborted ? new EarlyDriver(this.tools) : undefined;
		let message: any;
		try {
			message = this.signal.aborted ? await this.abortedAssistant() : await this.stream(turn, early);
		} catch (error) {
			early?.discard();
			throw error;
		}
		const stopReason: string = message.stopReason;
		// A message cut by error, abort or the output limit runs none of its calls, early ones included.
		if (["error", "aborted", "length"].includes(stopReason)) early?.discard();
		const results: any[] = [];
		this.tools.hasMore = false;
		this.tools.halted = false;
		if (stopReason !== "error" && stopReason !== "aborted") {
			const calls = message.content.filter((block: any) => block.type === "toolCall") as AgentToolCall[];
			if (calls.length === 0) early?.dispose();
			else {
				try {
					results.push(...(await this.tools.run(calls, stopReason, early)));
				} catch (error) {
					early?.discard();
					throw error;
				}
				early?.dispose();
			}
		}
		const abortedBefore = this.signal.aborted;
		const finish = await this.call("turn.finish", { turn, toolCallIds: results.map((result) => result.toolCallId) });
		await this.event({ type: "turn_end", message, toolResults: results });
		return { finish, abortedBefore };
	}

	// -- the model request -----------------------------------------------------------------------------------------

	private async abortedAssistant() {
		const { model, thinkingLevel } = this.spec;
		const message = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "aborted",
			errorMessage: "Request was aborted",
			timestamp: Date.now(),
			thinkingLevel,
		};
		await this.event({ type: "message_start", message: { ...message } as any });
		await this.event({ type: "message_end", message: message as any });
		return message;
	}

	private async stream(turn: number, early: EarlyDriver | undefined) {
		let queue: Promise<unknown> = Promise.resolve();
		let started = false;
		const chunk = ({ event }: { event: AssistantMessageEvent }) => {
			early?.observe(event);
			queue = queue.then(async () => {
				if (event.type === "start") {
					started = true;
					await this.event({ type: "message_start", message: { ...event.partial } });
				} else if (started && event.type !== "done" && event.type !== "error") {
					await this.event({
						type: "message_update",
						assistantMessageEvent: event,
						message: { ...event.partial },
					});
				}
			});
			void queue.catch(() => {});
		};
		const reply = await this.call("model.stream", { turn }, { chunk });
		await queue;
		const message = reply.message as any;
		if (!started) await this.event({ type: "message_start", message: { ...message } });
		await this.event({ type: "message_end", message });
		return message;
	}
}
