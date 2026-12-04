/**
 * The tool batches of the in-memory sequencer (a test double; see `runtime-sequencer.ts`): the calls of one assistant
 * message through `tool.prepare` and `tool.execute`, their events, and the result messages the runtime records,
 * phases included (the host's, merged with the queue wait, held time and `early` only the runtime sees).
 */
import type { AgentEvent, AgentToolCall } from "../../src/index.ts";
import type {
	RuntimePortHandlers,
	RuntimePortName,
	RuntimeRunSpec,
} from "../../../coding-agent/src/core/runtime-agent/index.ts";
import type { EarlyDriver, EarlyRun } from "./runtime-sequencer-early.ts";
import { UpdateStream } from "./runtime-sequencer-early.ts";

/**
 * Orders the calls of one assistant message as they are added, in call order: a shared call starts once the last
 * exclusive call before it ended; an exclusive call starts once every earlier call ended, and every later call waits for
 * it. A failed call releases the calls behind it like a finished one.
 */
class ToolSchedule {
	private lastExclusive: Promise<void> = Promise.resolve();
	private sharedSinceExclusive: Promise<void>[] = [];

	add<T>(concurrency: "shared" | "exclusive", run: () => Promise<T>): Promise<T> {
		const start =
			concurrency === "exclusive"
				? Promise.all([this.lastExclusive, ...this.sharedSinceExclusive])
				: this.lastExclusive;
		const task = start.then(run);
		const settled = task.then(
			() => undefined,
			() => undefined,
		);
		if (concurrency === "exclusive") {
			this.lastExclusive = settled;
			this.sharedSinceExclusive = [];
		} else {
			this.sharedSinceExclusive.push(settled);
		}
		return task;
	}
}

type Handler<P extends RuntimePortName> = RuntimePortHandlers[P];
type Req<P extends RuntimePortName> = Parameters<Handler<P>>[0];
type Rep<P extends RuntimePortName> = Awaited<ReturnType<Handler<P>>>;
export type ToolResult = Rep<"tool.execute">;

/** What the batches need of the sequencer. */
export interface BatchHost {
	readonly spec: RuntimeRunSpec;
	readonly signal: AbortSignal;
	call<P extends RuntimePortName>(
		port: P,
		request: Req<P>,
		options?: { signal?: AbortSignal; chunk?: (payload: any) => void },
	): Promise<Rep<P>>;
	event(event: AgentEvent): Promise<unknown>;
}

const abortedResult = (): ToolResult => ({
	content: [{ type: "text", text: "Operation aborted" }],
	details: {},
	isError: true,
});

interface Finished {
	toolCall: AgentToolCall;
	result: ToolResult;
	durationMs?: number;
	/** Milliseconds the call waited on the schedule for the calls before it. */
	queuedMs?: number;
	early?: boolean;
	/** When its end was announced; its result is recorded once the batch returns. */
	endedAt?: number;
}

const ms = (since: number) => Math.round(performance.now() - since);

/** The phases of a recorded result: a millisecond or more each, `early` only when set, nothing when empty. */
function phasesOf({ result, queuedMs, early, endedAt }: Finished) {
	const merged: Record<string, number | boolean> = {};
	const given = result.phases ?? {};
	const held = endedAt === undefined ? 0 : ms(endedAt);
	for (const [key, value] of [
		["prepareMs", given.prepareMs],
		["queuedMs", queuedMs ?? given.queuedMs],
		["finalizeMs", given.finalizeMs],
		["heldMs", held],
	] as const) {
		if (value !== undefined && value >= 1) merged[key] = value;
	}
	if (early || given.early) merged.early = true;
	return Object.keys(merged).length > 0 ? merged : undefined;
}

export class ToolBatches {
	private readonly host: BatchHost;
	/** A call of the last batch ended in preparation with a halt. */
	halted = false;
	/** The last batch's results asked for another request. */
	hasMore = false;
	readonly updateStreams = new Map<string, UpdateStream>();

	constructor(host: BatchHost) {
		this.host = host;
	}

	get signal(): AbortSignal {
		return this.host.signal;
	}

	event(event: AgentEvent): Promise<unknown> {
		return this.host.event(event);
	}

	/** The result messages of a finished batch, recorded in call order. */
	async run(
		calls: AgentToolCall[],
		stopReason: string,
		early: EarlyDriver | undefined,
	): Promise<ReturnType<ToolBatches["resultMessage"]>[]> {
		this.halted = false;
		const finished = stopReason === "length" ? await this.truncated(calls) : await this.batch(calls, early);
		this.hasMore = !finished.every((entry) => entry.result.terminate === true);
		return finished.map((entry) => this.resultMessage(entry));
	}

	private start(toolCall: AgentToolCall) {
		return this.event({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});
	}

	private endCall(entry: Finished) {
		const { toolCall, result, durationMs } = entry;
		entry.endedAt = performance.now();
		// The phases belong to the recorded result message, not to the tool's result.
		const { phases: _phases, ...eventResult } = result;
		return this.event({
			type: "tool_execution_end",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			result: eventResult as any,
			isError: result.isError,
			...(durationMs === undefined ? {} : { durationMs }),
		});
	}

	private resultMessage(entry: Finished) {
		const { toolCall, result, durationMs } = entry;
		const phases = phasesOf(entry);
		return {
			role: "toolResult",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			content: result.content,
			details: result.details,
			...(result.structuredContent === undefined ? {} : { structuredContent: result.structuredContent }),
			usage: result.usage,
			isError: result.isError,
			...(durationMs === undefined ? {} : { durationMs }),
			...(phases ? { phases } : {}),
			timestamp: Date.now(),
		};
	}

	private async announce(finished: Finished[]) {
		for (const entry of finished) {
			const message = this.resultMessage(entry) as any;
			await this.event({ type: "message_start", message });
			await this.event({ type: "message_end", message });
		}
	}

	prepare(toolCall: AgentToolCall, early = false, signal?: AbortSignal) {
		return this.host.call(
			"tool.prepare",
			{ toolCallId: toolCall.id, name: toolCall.name, input: toolCall.arguments, early },
			{ signal },
		);
	}

	/**
	 * Execute a call; its updates become `tool_execution_update` events as they arrive, in order. An early call's
	 * updates wait until its batch reached it (`updates.attach()`), after its `tool_execution_start`.
	 */
	async execute(toolCall: AgentToolCall, early = false, signal?: AbortSignal) {
		const startedAt = performance.now();
		const updates = new UpdateStream(this, toolCall, !early);
		this.updateStreams.set(toolCall.id, updates);
		const result = await this.host.call(
			"tool.execute",
			{ toolCallId: toolCall.id, name: toolCall.name, input: toolCall.arguments, early },
			{ signal, chunk: (payload) => updates.push(payload.partial) },
		);
		const durationMs = Math.round(performance.now() - startedAt);
		await updates.attach();
		return { result, durationMs };
	}

	/** Skip the calls the loop did not reach: each gets a start, an aborted end and a result. */
	private async skip(calls: AgentToolCall[]): Promise<Finished[]> {
		const skipped: Finished[] = [];
		for (const toolCall of calls) {
			await this.start(toolCall);
			const finished = { toolCall, result: abortedResult() };
			await this.endCall(finished);
			skipped.push(finished);
		}
		return skipped;
	}

	private async truncated(calls: AgentToolCall[]): Promise<Finished[]> {
		const finished: Finished[] = [];
		for (const toolCall of calls) {
			await this.start(toolCall);
			const prepared = await this.prepare(toolCall);
			const entry = { toolCall, result: prepared.result! };
			await this.endCall(entry);
			await this.announce([entry]);
			finished.push(entry);
		}
		return finished;
	}

	private async batch(calls: AgentToolCall[], early?: EarlyDriver): Promise<Finished[]> {
		if (this.host.spec.toolExecution === "sequential") return this.sequential(calls);
		return this.parallel(calls, early?.take(calls) ?? []);
	}

	private async sequential(calls: AgentToolCall[]): Promise<Finished[]> {
		const done: Finished[] = [];
		let halted = false;
		for (const [index, toolCall] of calls.entries()) {
			await this.start(toolCall);
			const prepared = await this.prepare(toolCall);
			let entry: Finished;
			if (prepared.run === "blocked") {
				halted = prepared.halt === true;
				entry = { toolCall, result: prepared.result! };
			} else {
				const executed = await this.execute(toolCall);
				entry = { toolCall, ...executed };
			}
			await this.endCall(entry);
			await this.announce([entry]);
			done.push(entry);
			if (this.host.signal.aborted || halted) {
				const skipped = await this.skip(calls.slice(index + 1));
				await this.announce(skipped);
				done.push(...skipped);
				break;
			}
		}
		this.halted = halted;
		return done;
	}

	private async parallel(calls: AgentToolCall[], early: EarlyRun[]): Promise<Finished[]> {
		const schedule = new ToolSchedule();
		const finished: Array<Finished | Promise<Finished>> = [];
		let halted = false;
		const abandon = (reason: unknown) => {
			for (const run of early) {
				if (run.consumed || run.discarded) continue;
				run.discarded = true;
				run.abort(reason);
			}
		};
		const abortedReason = () => this.host.signal.reason ?? new Error("Operation aborted");
		try {
			for (const [index, toolCall] of calls.entries()) {
				await this.start(toolCall);
				if (this.host.signal.aborted) {
					abandon(abortedReason());
					const entry = { toolCall, result: abortedResult() };
					await this.endCall(entry);
					finished.push(entry, ...(await this.skip(calls.slice(index + 1))));
					break;
				}
				const earlyPrep = await early[index]?.prep;
				const earlyRun = earlyPrep && earlyPrep.kind !== "skipped" ? early[index] : undefined;
				if (earlyRun) {
					earlyRun.consumed = true;
					void this.updateStreams.get(toolCall.id)?.attach();
				}
				const prepared = earlyRun ? earlyPrep.reply : await this.prepare(toolCall);
				if (prepared.run === "blocked") {
					if (prepared.halt) halted = true;
					const entry = { toolCall, result: prepared.result! };
					await this.endCall(entry);
					finished.push(entry);
					if (this.host.signal.aborted || halted) {
						abandon(halted ? new Error("Tool batch halted") : abortedReason());
						finished.push(...(await this.skip(calls.slice(index + 1))));
						break;
					}
					continue;
				}
				const concurrency = prepared.run === "shared" ? "shared" : "exclusive";
				const queuedAt = performance.now();
				finished.push(
					schedule.add(concurrency, async () => {
						const queuedMs = ms(queuedAt);
						const executed = earlyRun ? (await earlyRun.exec)! : await this.execute(toolCall);
						const entry: Finished = earlyRun
							? { toolCall, ...executed, early: true }
							: { toolCall, ...executed, queuedMs };
						await this.endCall(entry);
						return entry;
					}),
				);
				if (this.host.signal.aborted) {
					abandon(abortedReason());
					finished.push(...(await this.skip(calls.slice(index + 1))));
					break;
				}
			}
			const done = await Promise.all(finished.map(async (entry) => entry));
			this.halted = halted;
			await this.announce(done);
			return done;
		} catch (error) {
			abandon(error);
			throw error;
		}
	}
}
