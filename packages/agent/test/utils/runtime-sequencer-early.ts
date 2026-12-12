/** Early starts and tool updates of the in-memory sequencer (a test double; see `runtime-sequencer.ts`). */
import type { AssistantMessageEvent } from "@octocodeai/octocode-ai";
import type { AgentEvent, AgentToolCall } from "../../src/index.ts";
import type { RuntimePortHandlers } from "../../../coding-agent/src/core/runtime-agent/index.ts";

type Rep<P extends keyof RuntimePortHandlers> = Awaited<ReturnType<RuntimePortHandlers[P]>>;
type ToolResult = Rep<"tool.execute">;

/** What the early driver and the update stream need of the sequencer. */
export interface EarlyHost {
	readonly signal: AbortSignal;
	event(event: AgentEvent): Promise<unknown>;
	prepare(toolCall: AgentToolCall, early?: boolean, signal?: AbortSignal): Promise<Rep<"tool.prepare">>;
	execute(
		toolCall: AgentToolCall,
		early?: boolean,
		signal?: AbortSignal,
	): Promise<{ result: ToolResult; durationMs: number }>;
}

const BLOCK_STARTS = new Set(["text_start", "thinking_start", "toolcall_start"]);

export interface EarlyRun {
	toolCall: AgentToolCall;
	prep: Promise<{ kind: "prepared" | "blocked" | "skipped"; reply: Rep<"tool.prepare"> }>;
	exec: Promise<{ result: ToolResult; durationMs: number } | undefined>;
	abort: (reason?: unknown) => void;
	consumed: boolean;
	discarded: boolean;
}

/** The updates of one call, delivered as events one after another once `attach` was called. */
export class UpdateStream {
	private chain: Promise<unknown> = Promise.resolve();
	private buffered: ToolResult[] = [];
	private live: boolean;

	private readonly sequencer: EarlyHost;
	private readonly toolCall: AgentToolCall;

	constructor(sequencer: EarlyHost, toolCall: AgentToolCall, live: boolean) {
		this.sequencer = sequencer;
		this.toolCall = toolCall;
		this.live = live;
	}

	push(partial: ToolResult): void {
		if (!this.live) this.buffered.push(partial);
		else this.send(partial);
	}

	private send(partial: ToolResult): void {
		this.chain = this.chain.then(() =>
			this.sequencer.event({
				type: "tool_execution_update",
				toolCallId: this.toolCall.id,
				toolName: this.toolCall.name,
				args: this.toolCall.arguments,
				partialResult: partial as any,
			}),
		);
		void this.chain.catch(() => {});
	}

	/** Go live: send what was held, and resolve once everything sent was delivered. */
	async attach(): Promise<void> {
		this.live = true;
		for (const partial of this.buffered.splice(0)) this.send(partial);
		await this.chain.catch(() => {});
	}
}

/** Starts the calls of a streaming message that the host allows, in call order, as `EarlyToolCalls` does. */
export class EarlyDriver {
	private readonly runs: EarlyRun[] = [];
	private ended: Array<{ index: number; toolCall: AgentToolCall }> = [];
	private closed = false;

	private readonly sequencer: EarlyHost;

	constructor(sequencer: EarlyHost) {
		this.sequencer = sequencer;
	}

	observe(event: AssistantMessageEvent): void {
		if (this.closed) return;
		if (event.type === "toolcall_end") {
			this.ended.push({ index: event.contentIndex, toolCall: event.toolCall });
			return;
		}
		if (!BLOCK_STARTS.has(event.type) || !("contentIndex" in event)) return;
		const settled = this.ended.filter((entry) => entry.index < event.contentIndex);
		this.ended = this.ended.filter((entry) => entry.index >= event.contentIndex);
		for (const entry of settled) this.consider(entry.toolCall);
	}

	private consider(toolCall: AgentToolCall): void {
		if (this.closed) return;
		const controller = new AbortController();
		const parent = this.sequencer.signal;
		const link = () => controller.abort(parent.reason);
		if (parent.aborted) link();
		else parent.addEventListener("abort", link, { once: true });
		// Mirror the Rust preparation chain. Only preparations serialize, executions may overlap.
		const previous = this.runs.at(-1)?.prep;
		const prep: EarlyRun["prep"] = (async () => {
			if (previous) {
				const prior = await previous;
				if (controller.signal.aborted || prior.kind === "skipped" || prior.reply.halt) {
					return { kind: "skipped", reply: prior.reply };
				}
			}
			const reply = await this.sequencer.prepare(toolCall, true, controller.signal);
			if (reply.halt) this.closed = true;
			if (reply.run === "blocked") return { kind: "blocked", reply };
			if (reply.mayStartEarly !== true || reply.run !== "shared") {
				this.closed = true;
				return { kind: "skipped", reply };
			}
			return { kind: "prepared", reply };
		})();
		const exec = prep
			.then((prepared) =>
				prepared.kind === "prepared" ? this.sequencer.execute(toolCall, true, controller.signal) : undefined,
			)
			.finally(() => parent.removeEventListener("abort", link));
		void exec.catch(() => {});
		this.runs.push({
			toolCall,
			prep,
			exec,
			consumed: false,
			discarded: false,
			abort: (reason) => {
				parent.removeEventListener("abort", link);
				controller.abort(reason ?? new Error("Early tool call abandoned"));
			},
		});
	}

	/** The message ended cleanly: hand over the started calls, a prefix of `toolCalls`; a mismatch discards them all. */
	take(toolCalls: readonly AgentToolCall[]): EarlyRun[] {
		this.closed = true;
		if (this.runs.some((run, index) => toolCalls[index]?.id !== run.toolCall.id)) {
			this.discard();
			return [];
		}
		return this.runs;
	}

	dispose(): void {
		this.closed = true;
		this.abandonUnconsumed();
	}

	discard(): void {
		this.closed = true;
		this.abandonUnconsumed(new Error("Assistant message did not complete"));
		this.runs.length = 0;
	}

	private abandonUnconsumed(reason?: unknown): void {
		for (const run of this.runs) {
			if (run.consumed || run.discarded) continue;
			run.discarded = true;
			run.abort(reason);
		}
	}
}
