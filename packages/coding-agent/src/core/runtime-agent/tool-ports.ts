import type {
	HostReplyPayload,
	HostRequest,
	HostToolPhases,
	HostToolResult,
} from "@octocodeai/octocode-contracts/host-ports";
import {
	createErrorToolResult,
	describeTruncatedToolCall,
	executePreparedToolCall,
	finalizeExecutedToolCall,
	prepareEarlyToolCall,
	prepareToolCall,
	resolveToolConcurrency,
	type AgentToolCall,
	type AgentToolResult,
	type DeferredToolCall,
} from "@octocodeai/octocode-agent-core";
import type { AssistantMessage } from "@octocodeai/octocode-ai";
import type { PortCallContext } from "./ports.ts";
import type { EarlyChain, RunState } from "./run-state.ts";

type Prepare = HostReplyPayload<"tool.prepare">;

/** A tool result as the ports carry it: `isError` always stated, content never missing. */
function toHostResult(result: AgentToolResult<any>, isError: boolean, phases?: HostToolPhases): HostToolResult {
	return {
		...result,
		content: result.content ?? [],
		isError,
		...(phases && Object.keys(phases).length > 0 ? { phases } : {}),
	};
}

/** The preparation time a call spent, as a phase (a millisecond or more). */
function preparePhases(prepareMs: number | undefined): HostToolPhases | undefined {
	return prepareMs !== undefined && prepareMs >= 1 ? { prepareMs } : undefined;
}

function fromHostResult(result: HostToolResult): AgentToolResult<any> {
	const { isError: _isError, phases: _phases, ...rest } = result;
	return rest as AgentToolResult<any>;
}

/** The call as the message carries it: the final message's, or the partial one an early call is read from. */
function findCall(run: RunState, toolCallId: string): AgentToolCall {
	const message = run.partialInContext ? run.context.messages.at(-1) : run.lastAssistant;
	const found = (message?.role === "assistant" ? message : run.lastAssistant)?.content.find(
		(block) => block.type === "toolCall" && block.id === toolCallId,
	);
	if (found?.type === "toolCall") return found;
	throw new Error(`Unknown tool call ${toolCallId}`);
}

/** The message the hooks see: the final message, or for an early call a snapshot of the partial one. */
function messageFor(run: RunState, early: boolean): AssistantMessage {
	if (!early && run.lastAssistant) return run.lastAssistant;
	const partial = run.context.messages.at(-1) as AssistantMessage;
	return { ...partial, content: [...partial.content] };
}

/** An early call may start only when its tool is known, its arguments are whole and shared, and the host agrees. */
function mayStartEarly(run: RunState, toolCall: AgentToolCall): boolean {
	const policy = run.config.earlyStart;
	const tool =
		run.context.tools?.find((candidate) => candidate.name === toolCall.name) ??
		run.config.resolveUndeclaredTool?.(toolCall.name);
	if (!policy || !tool || toolCall.argumentsError !== undefined) return false;
	let preparedArgs: unknown = toolCall.arguments;
	if (tool.prepareArguments) {
		try {
			preparedArgs = tool.prepareArguments.call(tool, structuredClone(toolCall.arguments));
		} catch {
			return false;
		}
	}
	return (
		typeof preparedArgs === "object" &&
		preparedArgs !== null &&
		!Array.isArray(preparedArgs) &&
		resolveToolConcurrency(tool, preparedArgs) === "shared" &&
		policy.mayStart({ ...toolCall, arguments: preparedArgs as AgentToolCall["arguments"] }, tool)
	);
}

const notEarly = (toolCall: AgentToolCall): Prepare => ({
	run: "shared",
	input: toolCall.arguments,
	mayStartEarly: false,
});

/** `tool.prepare`: find the tool, validate and prepare its arguments, run `beforeToolCall`; report how the call runs. */
export async function toolPrepare(
	run: RunState,
	request: HostRequest<"tool.prepare">,
	context: PortCallContext<"tool.prepare">,
): Promise<Prepare> {
	const early = request.early;
	// The partial message an early call reads is mirrored by the unacked deltas before it.
	await run.drainEvents();
	const signal = AbortSignal.any([run.signal, context.signal]);
	const toolCall = findCall(run, request.toolCallId);
	const assistantMessage = messageFor(run, early);
	if (!early && assistantMessage.stopReason === "length") {
		// A message cut by the output limit may hold incomplete arguments: none of its calls is safe to run.
		const result = createErrorToolResult(describeTruncatedToolCall(toolCall, assistantMessage));
		run.outcomes.set(toolCall.id, { toolCall, result, isError: true });
		return { run: "blocked", result: toHostResult(result, true) };
	}
	const earlier = early ? undefined : run.earlyBlocked.get(toolCall.id);
	if (earlier) {
		// A clean message keeps an early preparation's result. A truncated message always uses the limit error above.
		if (earlier.halt) run.halted = true;
		run.outcomes.set(toolCall.id, { toolCall, result: fromHostResult(earlier.result!), isError: true });
		return earlier;
	}
	// An early call the runtime drops before its batch reaches it is reported discarded, once its hook may have seen it.
	if (early) {
		context.signal.addEventListener(
			"abort",
			() => {
				run.reportDiscarded(toolCall.id);
			},
			{ once: true },
		);
	}
	let preparation: Awaited<ReturnType<typeof prepareToolCall>> | DeferredToolCall;
	if (early) {
		// Early preparations run one after another, in call order: one that fails the gate closes early starts for the
		// rest of the message, and one that was deferred withdraws the calls queued behind it.
		const previous = run.earlyChain;
		let settle: (state: EarlyChain) => void = () => {};
		run.earlyChain = new Promise<EarlyChain>((resolve) => {
			settle = resolve;
		});
		const last = await previous;
		if (last !== "open" || !mayStartEarly(run, toolCall)) {
			run.withdrawn.add(toolCall.id);
			settle(last === "open" ? "closed" : last);
			return notEarly(toolCall);
		}
		try {
			const config = { ...run.config };
			if (run.config.beforeToolCall) {
				config.beforeToolCall = (...args) => {
					run.earlyPolicySeen.add(toolCall.id);
					return run.config.beforeToolCall!(...args);
				};
			}
			preparation = await prepareEarlyToolCall(run.context, assistantMessage, toolCall, config, signal);
		} finally {
			settle("open");
		}
		if (preparation.kind === "deferred") {
			run.withdrawn.add(toolCall.id);
			run.earlyChain = Promise.resolve("deferred");
			return notEarly(toolCall);
		}
		if (!preparation.sawBeforeToolCall) run.withdrawn.add(toolCall.id);
	} else {
		preparation = await prepareToolCall(run.context, assistantMessage, toolCall, run.config, signal);
	}
	if (preparation.kind === "immediate") {
		const blocked: Prepare = {
			run: "blocked",
			result: toHostResult(preparation.result, preparation.isError, preparePhases(preparation.prepareMs)),
			...(preparation.halt ? { halt: true } : {}),
		};
		if (early) {
			// Nothing starts; the batch asks again and is answered from here.
			run.earlyBlocked.set(toolCall.id, blocked);
			return blocked;
		}
		if (preparation.halt) run.halted = true;
		run.outcomes.set(toolCall.id, { toolCall, result: preparation.result, isError: preparation.isError });
		return blocked;
	}
	let attach = () => {};
	const attached = new Promise<void>((resolve) => {
		attach = resolve;
	});
	run.prepared.set(toolCall.id, { prepared: preparation, assistantMessage, early, attach, attached });
	// A tool resolved on demand schedules by its own class, as in the loop: the host alone decides whether it starts early.
	return {
		run: resolveToolConcurrency(preparation.tool, preparation.args),
		input: preparation.args,
		...(early ? { mayStartEarly: true } : {}),
		...(preparation.tool.abortGraceMs === undefined ? {} : { abortGraceMs: preparation.tool.abortGraceMs }),
		...(preparation.tool.launchesProcess === true ? { launchesProcess: true } : {}),
	};
}

const settled = () => undefined;
const abortion = (signal: AbortSignal) =>
	new Promise<void>((resolve) => {
		if (signal.aborted) resolve();
		else signal.addEventListener("abort", () => resolve(), { once: true });
	});

/** `tool.execute`: revalidate, execute with updates as chunks, then `afterToolCall`; honours the run's and the call's abort. */
export async function toolExecute(
	run: RunState,
	request: HostRequest<"tool.execute">,
	context: PortCallContext<"tool.execute">,
): Promise<HostToolResult> {
	const entry = run.prepared.get(request.toolCallId);
	if (!entry) throw new Error(`Tool call ${request.toolCallId} was not prepared`);
	const { prepared, assistantMessage } = entry;
	const { toolCall } = prepared;
	const signal = AbortSignal.any([run.signal, context.signal]);
	const work = (async () => {
		const executed = await executePreparedToolCall(
			prepared,
			signal,
			(partial) => {
				context.chunk({ partial: toHostResult(partial, false) });
			},
			run.config.onListenerError,
			run.config.onAbandonedTools,
		);
		// An early call finishes with the batch: `afterToolCall` sees the whole message.
		if (entry.early) await Promise.race([entry.attached, abortion(context.signal)]);
		const finalized = await finalizeExecutedToolCall(
			run.context,
			run.lastAssistant ?? assistantMessage,
			prepared,
			executed,
			run.config,
			signal,
		);
		run.outcomes.set(toolCall.id, finalized);
		// The host's phases (preparation, finalization); the runtime adds the queue wait, the held time and `early`.
		const { prepareMs, finalizeMs } = finalized.phases ?? {};
		return toHostResult(finalized.result, finalized.isError, {
			...(prepareMs === undefined ? {} : { prepareMs }),
			...(finalizeMs === undefined ? {} : { finalizeMs }),
		});
	})();
	// A cancelled call is abandoned: the agent waits (bounded) for it to end before going idle after a failure.
	context.signal.addEventListener("abort", () => run.config.onAbandonedTools?.(work.then(settled, settled)), {
		once: true,
	});
	return work;
}
