import type { Api, Model, Usage } from "@octocodeai/octocode-ai";
import type { HostPortRegistry } from "../../../core/rust-core/host-ports.ts";
import { SessionManager } from "../../../core/session-manager.ts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { emptyUsage } from "../../shared/util.ts";
import type { ChildRun } from "../process/run-phase.ts";
import { type ChildSession } from "../process/session.ts";
import type { RunHost } from "../run-host/index.ts";
import { RunHosts } from "../run-host/registry.ts";
import { runHostRefusal } from "../run-host/support.ts";
import type { RunHostParent } from "../run-host/session.ts";
import { buildRunCapabilityLease } from "./run-lease.ts";
import { PoolUnsupportedRunError } from "./unsupported-run.ts";
import { savedHistory } from "./resume-history.ts";
import type { HostedRunInputs, RustStartRunRequest } from "./rust-pool-types.ts";

/** What the host's `model.stream` replies billed for one run, in dollars by kind. */
export class CostMeter {
	#total: Usage["cost"] = emptyUsage().cost;

	/** Adds the cost of one final assistant message (`message.usage.cost`); a reply without one adds nothing. */
	add(message: unknown): void {
		const cost = (message as { usage?: { cost?: Partial<Usage["cost"]> } } | undefined)?.usage?.cost;
		if (!cost) return;
		const sum = (a: number, b: unknown) => a + (typeof b === "number" && Number.isFinite(b) ? b : 0);
		const t = this.#total;
		this.#total = {
			input: sum(t.input, cost.input),
			output: sum(t.output, cost.output),
			cacheRead: sum(t.cacheRead, cost.cacheRead),
			cacheWrite: sum(t.cacheWrite, cost.cacheWrite),
			total: sum(t.total, cost.total),
		};
	}

	get total(): Usage["cost"] {
		return this.#total;
	}
}

/** A hosted run's start request and the meter of what its model replies billed. */
export interface HostedStart {
	readonly request: RustStartRunRequest;
	readonly cost: CostMeter;
}

/**
 * The run hosts of one pool: boots a host per run, serves its ports on the pool's registry, and releases it when the
 * run ends. The conversation file of a hosted run has one writer, the runtime (`session_dir` of the start request);
 * the host's session only reads, so its pending entries never reach the file.
 */
export class HostedRuns {
	readonly #hosts: RunHosts;
	readonly #parent: (run: ChildRun) => Promise<RunHostParent> | RunHostParent;

	constructor(registry: HostPortRegistry, parent: (run: ChildRun) => Promise<RunHostParent> | RunHostParent) {
		this.#hosts = new RunHosts(registry);
		this.#parent = parent;
	}

	/** Boots the host of `run` and returns the start request that has the runtime use it for every tool and model call. */
	async open(
		run: ChildRun,
		runId: string,
		session: ChildSession,
		resolveInputs: (model: Model<Api>) => HostedRunInputs,
	): Promise<HostedStart> {
		const refusal = runHostRefusal(run);
		if (refusal) throw new PoolUnsupportedRunError(refusal);
		const { createRunHost, RunHostUnsupported } = await import("../run-host/index.ts");
		let host: RunHost;
		try {
			host = await createRunHost(run, await this.#parent(run), runId);
		} catch (error) {
			if (error instanceof RunHostUnsupported) throw new PoolUnsupportedRunError(error.message);
			throw error;
		}
		const cost = new CostMeter();
		const stream = host.handlers["model.stream"];
		this.#hosts.add({
			...host,
			handlers: {
				...host.handlers,
				"model.stream": async (payload, ctx) => {
					const reply = await stream(payload, ctx);
					cost.add(reply.message);
					return reply;
				},
			},
		});
		const model = host.session.model;
		let inputs: HostedRunInputs;
		try {
			if (!model) throw new Error(`Subagent ${run.identity.id} has no model: its session chose none.`);
			inputs = resolveInputs(model);
		} catch (error) {
			await this.#hosts.remove(runId);
			throw error;
		}
		const thinking = host.session.thinkingLevel;
		const history = savedHistory(session);
		return {
			cost,
			request: {
				runId,
				lease: buildRunCapabilityLease({ cwd: run.cwd, identity: run.identity, profile: run.profile }),
				systemPrompt: host.systemPrompt,
				initialMessages: [...history, ...host.startMessages] as never,
				// The runtime writes what the file lacks: the task and what `before_agent_start` handlers added to it.
				historyMessages: history.length,
				tools: host.toolDeclarations as RustStartRunRequest["tools"],
				endpoint: inputs.endpoint,
				modelTransport: "host",
				hostModel: { provider: model.provider, id: model.id, api: model.api },
				...(thinking && thinking !== "off" ? { thinking } : {}),
				maxRequests: inputs.maxRequests,
				sessionDir: session.dir,
				sessionId: session.id,
				...(run.identity.goal ? { goal: run.identity.goal } : {}),
				...(inputs.autoCompactTokens !== undefined ? { autoCompactTokens: inputs.autoCompactTokens } : {}),
				...(inputs.prefixStagger ? { prefixStagger: inputs.prefixStagger } : {}),
				...(inputs.texts ? { texts: inputs.texts } : {}),
			},
		};
	}

	/** Stops serving the run and releases its host (session, MCP servers, handoff files). Never rejects. */
	close(runId: string): Promise<void> {
		return this.#hosts.remove(runId).catch(() => undefined);
	}

	dispose(): Promise<void> {
		return this.#hosts.dispose();
	}
}

/**
 * Copies a finished run's conversation file into the agent database, as a process child's own writes do. The runtime
 * wrote the file; opening it reads it and starts the mirror. Best effort: a transcript that cannot be mirrored is
 * still on disk, and the run's result does not depend on it.
 */
export async function mirrorTranscript(file: string): Promise<string | undefined> {
	try {
		await SessionManager.openAsync(file);
		return undefined;
	} catch (error) {
		return errorMessage(error);
	}
}
