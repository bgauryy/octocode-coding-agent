import {
	Agent,
	type AgentMessage,
	type AgentOptions,
	createAgentContext,
	type InputBatch,
} from "@octocodeai/octocode-agent-core";
import type { AgentRuntime, RuntimePortHandlers, RuntimeRunSpec } from "./ports.ts";
import { buildRunSpec } from "./run-spec.ts";
import { claimNextSteps } from "./next-steps.ts";
import { RunState } from "./run-state.ts";
import { deliverRuntimeEvent } from "./event-port.ts";
import { toolExecute, toolPrepare } from "./tool-ports.ts";
import { modelStream, turnBegin, turnFinish, turnPoll, turnPrepare } from "./turn-ports.ts";
import { restoreUnreadInput } from "./restore.ts";

export interface RuntimeAgentOptions extends AgentOptions {
	/** The runtime that sequences each run; the agent serves its ports. */
	runtime: AgentRuntime;
}

/**
 * An {@link Agent} whose runs are sequenced by a runtime: it asks the agent for each step over ports
 * (`turn.prepare`, `turn.begin`, `model.stream`, `tool.prepare`, `tool.execute`, `turn.finish`, `turn.poll`, `event`) and the agent answers from its
 * own state, queues and hooks. Everything else (state, queues, subscribe, the run lifecycle and its failure handling)
 * is the `Agent`'s.
 */
export class RuntimeAgent extends Agent {
	private readonly runtime: AgentRuntime;

	constructor(options: RuntimeAgentOptions) {
		super(options);
		if (!options?.runtime) throw new Error("RuntimeAgent needs a runtime");
		this.runtime = options.runtime;
	}

	protected override async runPromptMessages(
		messages: AgentMessage[],
		options: { skipInitialSteeringPoll?: boolean; initialKind?: InputBatch["kind"] } = {},
	): Promise<void> {
		await this.runThroughRuntime("prompt", messages, options);
	}

	protected override async runContinuation(): Promise<void> {
		await this.runThroughRuntime("continue", [], {});
	}

	private async runThroughRuntime(
		mode: RuntimeRunSpec["mode"],
		prompts: AgentMessage[],
		options: { skipInitialSteeringPoll?: boolean; initialKind?: InputBatch["kind"] },
	): Promise<void> {
		await this.runWithLifecycle(async (signal, emit) => {
			const config = this.createLoopConfig(options);
			const context = createAgentContext(this._state, this.pendingToolNames);
			const spec = buildRunSpec(mode, options.initialKind ?? "initial", prompts, context, config);
			const run = new RunState(spec, prompts, context, config, this.streamFunction, signal, emit);
			try {
				run.nextSteps = claimNextSteps(this, spec, prompts);
				await this.runtime.run(spec, portHandlers(run), signal);
			} catch (error) {
				throw run.listenerFailure?.error ?? error;
			} finally {
				// Input the host drained and the run never committed goes back into the queues.
				restoreUnreadInput(run);
			}
			if (run.listenerFailure) throw run.listenerFailure.error;
		});
	}
}

/** The handlers of one run's ports, over the run's state. */
export function portHandlers(run: RunState): RuntimePortHandlers {
	return {
		"turn.prepare": (request) => turnPrepare(run, request),
		"turn.begin": (request) => turnBegin(run, request),
		"model.stream": (request, context) => modelStream(run, context, request.maxPendingUpdates),
		"tool.prepare": (request, context) => toolPrepare(run, request, context),
		"tool.execute": (request, context) => toolExecute(run, request, context),
		"turn.finish": (request) => turnFinish(run, request),
		"turn.poll": (request) => turnPoll(run, request),
		event: async (request) => {
			await deliverRuntimeEvent(run, request);
			return {};
		},
	};
}
