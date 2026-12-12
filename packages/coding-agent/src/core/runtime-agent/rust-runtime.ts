import {
	type ChildRunBinding,
	currentChildRun,
	type RuntimeRunResult,
	type RuntimeStartExtras,
} from "../rust-core/child-run.ts";
import { type HostPortFrame, HostPortRegistry, HostRunScope } from "../rust-core/host-ports.ts";
import {
	processRuntime,
	type RuntimeFrame,
	type RuntimeRunOwner,
	type SharedRuntime,
} from "../rust-core/shared-runtime.ts";
import type { AgentRuntime, RuntimePortHandlers, RuntimePortName, RuntimeRunSpec } from "./ports.ts";

export interface RustRuntimeOptions {
	/** The runtime the runs start in; the process's own (`processRuntime`) when absent. */
	runtime?: SharedRuntime;
	/** The working directory the runtime reports for the run (`lease.cwd`); the process's when absent. */
	cwd?: string;
	/**
	 * The concurrency lane of the runs: `main` (default) is the interactive session's own, outside the limit; `subagent`
	 * runs count against the runtime's limit (`subagents.maxPool`).
	 */
	lane?: "main" | "subagent";
}

const PORTS: readonly RuntimePortName[] = [
	"turn.prepare",
	"turn.begin",
	"model.stream",
	"tool.prepare",
	"tool.execute",
	"turn.finish",
	"turn.poll",
	"event",
];

let sequence = 0;

/**
 * An {@link AgentRuntime} that runs each prompt or continue as one host-backed run in the Rust runtime (the addon's
 * pool, shared with the subagent executor): the run's start request names the host's tools and model, the runtime
 * sequences the turns and calls the run's ports, which the agent serves from its own state. One run per prompt or
 * continue, so events between prompts, `waitForIdle` and input queued while idle stay the agent's own; the agent's
 * steering and follow-up queues answer `turn.poll`, and an abort cancels the run. Throws `RustRuntimeMissingError`
 * when the addon is not built.
 *
 * A run made by the code of a child session (`withChildRun`) starts in the runtime of its binding, with the lane and the
 * start facts the binding gives (cache facts to continue from, the prompt-cache key, the stagger), and reports what the
 * runtime settled it with back to the binding. Whoever bound the child holds that runtime open.
 */
export function createRustRuntime(options: RustRuntimeOptions = {}): AgentRuntime & { dispose(): void } {
	let release: (() => void) | undefined;
	return {
		async run(spec, handlers, signal) {
			const bound = currentChildRun();
			const runtime = bound?.runtime ?? options.runtime ?? processRuntime();
			runtime.ensure();
			// The pool stays up while this runtime is in use, so a prompt does not start one. A bound child's runtime is
			// held open by whoever bound it.
			if (!bound) release ??= runtime.acquire();
			const extras = bound?.start();
			return runOnRuntime(runtime, spec, handlers, signal, {
				cwd: options.cwd ?? spec.cwd,
				lane: extras?.lane ?? options.lane ?? "main",
				extras,
				bound,
			});
		},
		/** Lets go of the pool (it shuts down with its last user). */
		dispose() {
			release?.();
			release = undefined;
		},
	};
}

/** How a run starts besides what its spec says. */
interface RunStart {
	cwd: string;
	lane: "main" | "subagent";
	extras: RuntimeStartExtras | undefined;
	bound: ChildRunBinding | undefined;
}

function startRequest(runId: string, spec: RuntimeRunSpec, { cwd, lane, extras }: RunStart): object {
	return {
		runId,
		...(lane === "main" ? { lane } : {}),
		lease: {
			runId,
			agentId: extras?.agentId ?? "main",
			cwd,
			readOnly: false,
			lean: false,
			hooks: "off",
			permissionMode: "full",
			permissionGrants: [],
			localResearchPreauthorized: false,
			allowedScratchRoots: [],
			allowedWriteRoots: [],
		},
		// The host sends every model request, so the endpoint only names the model and its cache settings.
		endpoint: {
			model: spec.model.id,
			provider: spec.model.provider,
			...(extras?.promptCacheKey ? { promptCacheKey: extras.promptCacheKey } : {}),
			...(extras?.cacheRetention ? { cacheRetention: extras.cacheRetention } : {}),
		},
		...(extras?.cache ? { cache: extras.cache } : {}),
		...(extras?.prefixStagger ? { prefixStagger: extras.prefixStagger } : {}),
		...(extras?.texts ? { texts: extras.texts } : {}),
		hostModel: spec.model,
		...(spec.thinkingLevel !== "off" ? { thinking: spec.thinkingLevel } : {}),
		hostTurns: {
			input: spec.input,
			inputKind: spec.inputKind,
			...(spec.mode === "continue" ? { continueFromContext: true } : {}),
			toolExecution: spec.toolExecution,
			earlyStart: spec.earlyStart,
			...(spec.deltaLane ? { deltaLane: spec.deltaLane } : {}),
		},
	};
}

async function runOnRuntime(
	runtime: SharedRuntime,
	spec: RuntimeRunSpec,
	handlers: RuntimePortHandlers,
	signal: AbortSignal,
	start: RunStart,
): Promise<RuntimeRunResult | undefined> {
	const runId = `${start.bound ? "child" : "main"}-${process.pid}-${(sequence += 1)}`;
	// The run's calls execute in the async context it started in, as a subagent's do.
	const scope = new HostRunScope();
	scope.begin(runId);
	const registry = new HostPortRegistry();
	for (const port of PORTS) {
		registry.register(
			port as never,
			((payload: never, ctx: { signal: AbortSignal; chunk: (p: never) => void }) =>
				(served[port] as (r: never, c: unknown) => unknown)(payload, {
					signal: ctx.signal,
					chunk: ctx.chunk,
				})) as never,
			// The runtime keeps these calls open after a cancel: a stream's aborted reply carries its partial message, and a
			// tool that stops in its grace period keeps its own result.
			{ repliesAfterCancel: port === "model.stream" || port === "tool.execute" },
		);
	}
	// Native call IDs restart at hc-1 for each pool. A late service reply must stay on its original handle.
	const handle = runtime.handle;
	let settled = false;
	const send = (frame: object) => !settled && runtime.handle === handle && runtime.send(frame);
	function onAbort(): void {
		send({ type: "cancel_run", runId, userStop: false });
	}
	// The run ends for the host with its `agent_end`: a cancel after it has nothing left to stop.
	const endsWithAgentEnd: RuntimePortHandlers["event"] = async (request, context) => {
		if ((request.event as { type?: string }).type === "agent_end") signal.removeEventListener("abort", onAbort);
		return handlers.event(request, context);
	};
	const served: RuntimePortHandlers = { ...handlers, event: endsWithAgentEnd };
	return new Promise<RuntimeRunResult | undefined>((resolve, reject) => {
		let result: RuntimeRunResult | undefined;
		let release = () => {};
		// Calls of the run that still run on the host. The runtime settles a cancelled run without waiting for them,
		// but the host's loop never ended while a hook or a stream it awaited was running: the run ends after them.
		const running = new Set<Promise<void>>();
		// The addon's event callback does not keep the process alive, so the run holds the event loop itself: without
		// it a process whose only pending work is this run (a print-mode prompt) exits with its promise unsettled.
		// oxlint-disable-next-line eslint/no-restricted-globals -- a keep-alive that must stay raw: it holds the event loop
		const hold = setInterval(() => {}, 2 ** 30);
		const finish = (error?: Error) => {
			if (settled) return;
			settled = true;
			clearInterval(hold);
			signal.removeEventListener("abort", onAbort);
			release();
			if (registry.activeCalls) registry.abortAll(error ?? new Error("Run ended before its host calls settled."));
			scope.end(runId);
			try {
				start.bound?.ended?.(runId, result);
			} catch (cleanup) {
				reject(error ? new AggregateError([error, cleanup], "Run and cleanup failed.") : cleanup);
				return;
			}
			if (error) reject(error);
			else resolve(result);
		};
		// Losing a chunk or a reply leaves Rust waiting for a call that can never finish.
		// A payload may fail to serialize even while the same pool accepts other commands.
		const sendService = (frame: HostPortFrame): boolean => {
			if (settled || runtime.handle !== handle) return false;
			if (runtime.send(frame)) return true;
			send({ type: "cancel_run", runId, userStop: false });
			finish(new Error(`Rust agent pool refused ${frame.type} for ${frame.callId}.`));
			return false;
		};
		const owner: RuntimeRunOwner = {
			frame(frame: RuntimeFrame) {
				if (frame.type === "host_call" || frame.type === "host_cancel") {
					const call = registry.dispatch(frame, sendService, scope);
					// A tool call is tracked by the agent itself (`onAbandonedTools`, bounded): it does not hold the run.
					if (frame.type === "host_call" && frame.port !== "tool.execute") {
						running.add(call);
						void call.finally(() => running.delete(call));
					}
				} else if (frame.type === "run_settled") {
					const error = frame.error;
					result = settledResult(frame);
					const failure = typeof error === "string" && frame.cancelled !== true ? new Error(error) : undefined;
					// A host call that ignores its abort (a provider stream that never settles) must not hold the run forever.
					const grace = setTimeout(() => finish(failure), HOST_CALLS_GRACE_MS);
					void Promise.allSettled(running).then(() => {
						clearTimeout(grace);
						finish(failure);
					});
				}
			},
			closed: (error) => finish(error),
		};
		try {
			release = runtime.claim(runId, owner);
			signal.addEventListener("abort", onAbort, { once: true });
			start.bound?.claimed?.(runId);
			const started = send({ type: "start_run", run: startRequest(runId, spec, start) });
			if (!started) finish(new Error("Rust agent pool is not running."));
			else if (signal.aborted) onAbort();
		} catch (error) {
			finish(error instanceof Error ? error : new Error(String(error)));
		}
	});
}

/** How long a settled run waits for its host calls still running before it ends without them. */
const HOST_CALLS_GRACE_MS = 2_000;

/** What a `run_settled` frame reports of its run. */
function settledResult(frame: RuntimeFrame): RuntimeRunResult {
	return {
		text: typeof frame.text === "string" ? frame.text : "",
		requests: typeof frame.requests === "number" ? frame.requests : 0,
		cancelled: frame.cancelled === true,
		...(frame.overloaded === true ? { overloaded: true } : {}),
		...(frame.cache ? { cache: frame.cache as RuntimeRunResult["cache"] } : {}),
		...(typeof frame.error === "string" ? { error: frame.error } : {}),
	};
}
