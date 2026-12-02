import type { Api, Model, Usage } from "@octocodeai/octocode-ai";
import type { HostCall, HostCancel, HostChunk, HostReply } from "@octocodeai/octocode-contracts/host-ports";
import type { HostPortRegistry } from "../../../core/rust-core/host-ports.ts";
import type {
	RustModelEndpointConfig,
	RustTokenUsage,
	RustToolDeclaration,
} from "../../../core/rust-core/napi-bridge.ts";
import { emptyUsage } from "../../shared/util.ts";
import type { SubagentOutcome } from "../process/outcome.ts";
import type { RunHostParent } from "../run-host/session.ts";
import type { ChildRun } from "../process/run-phase.ts";
import type { RunCapabilityLease } from "./run-lease.ts";

/** Waits `ms` between two starts; a stop (`signal`) must end the wait at once. */
export type StartupPause = (ms: number, signal: AbortSignal | undefined) => Promise<void>;

type ConcreteSubagentEngine = "rust-pool" | "process";

/** Strategy contract implemented by `RpcProcessExecutor` and `RustPoolExecutor`. */
export interface SubagentExecutor {
	readonly kind: ConcreteSubagentEngine;
	available?(): boolean;
	execute(run: ChildRun, wait?: StartupPause): Promise<SubagentOutcome>;
	close?(): Promise<void> | void;
}

/** Commands TS sends the pool; mirror `PoolCommand` in `crates/octocode-core-contracts/src/rpc.rs`. */
export type PoolCommandFrame =
	| { readonly type: "start_run"; readonly run: RustStartRunRequest }
	| { readonly type: "cancel_run"; readonly runId: string; readonly userStop?: boolean }
	/** Queues a message for the run's next request; ignored for a run that is unknown or settled. */
	| { readonly type: "steer"; readonly runId: string; readonly content: string }
	/** Queues a message that starts another turn once the run would otherwise settle. */
	| { readonly type: "follow_up"; readonly runId: string; readonly content: string }
	/** The host channel's answers to a `host_call`; shapes come from `packages/contracts/src/host-ports.ts`. */
	| HostChunk
	| HostReply;

export type PoolEventFrame =
	| { readonly type: "pong"; readonly id: string; readonly activeRuns: number }
	| {
			readonly type: "progress";
			readonly runId: string;
			readonly phase: "requesting" | "responding" | "tool_start" | "tool_end" | "denied";
			readonly detail?: string;
			readonly toolName?: string;
			readonly usage?: RustTokenUsage;
	  }
	| HostCall
	| HostCancel
	| {
			readonly type: "run_settled";
			readonly runId: string;
			readonly text: string;
			readonly outcome?: string;
			readonly usage: RustTokenUsage;
			readonly error?: string;
			readonly requests: number;
			readonly exposed: boolean;
			readonly cancelled: boolean;
			readonly sessionFile?: string;
	  };

/** Waits for a leader's cache entry: `ttlMs` is how long the entry it writes lives, `maxWaitMs` how long a follower waits for it. */
export interface RustPrefixStagger {
	readonly ttlMs: number;
	readonly maxWaitMs: number;
}

/**
 * Model-visible texts the Rust loop shows, rendered from Markdown by TS. `{tool}` and `{stopReason}` in a text are
 * replaced by the loop with the tool name and the turn's stop reason.
 */
export interface RustLoopTexts {
	/** Appended as a user note when two requests remain. */
	readonly budgetWrapUp?: string;
	/** The error result of a tool call cut off by the output limit. */
	readonly truncatedTurn?: string;
	/** The error result of a call to a tool the run does not have. */
	readonly unknownTool?: string;
}

/**
 * A tool declaration of a start request. `runner` says who runs the tool: `"host"` is run by the host through the
 * `tool.execute` port, behind the host's own permission pipeline, so the runtime runs no gate and no native tool of
 * that name for it. `runner` is not part of the declaration a model sees.
 */
interface RustRunToolDeclaration extends RustToolDeclaration {
	readonly runner?: "host" | "native";
}

/** What a hosted run needs besides its run host's prompt and tools: the request limit, compaction point, stagger and texts. */
export interface HostedRunInputs {
	/** Names the provider, the model and the cache settings; the run host sends the requests, so its url is never requested. */
	readonly endpoint: RustModelEndpointConfig;
	/** The request count at which the run stops; 0 turns the stop off. */
	readonly maxRequests: number;
	/** Context size at which the loop compacts; absent: the loop never compacts. */
	readonly autoCompactTokens?: number;
	/** Present only for a run that waits for its siblings' cache entry; absent: the loop never waits. */
	readonly prefixStagger?: RustPrefixStagger;
	readonly texts?: RustLoopTexts;
}

/** One message of `initialMessages`: any role, carried by the runtime as written. */
export interface RustInitialMessage {
	readonly role: string;
	readonly [field: string]: unknown;
}

/** The `start_run` payload: mirrors `StartRunRequest` in `crates/octocode-core-contracts/src/rpc.rs`. */
export interface RustStartRunRequest {
	readonly runId: string;
	readonly lease: RunCapabilityLease;
	/** The prompt assembled for the child's tool set; the runtime refuses an empty one. */
	readonly systemPrompt: string;
	/** The session's earlier messages in the shape the session file holds them, then the new task (a user message) last. */
	readonly initialMessages: readonly RustInitialMessage[];
	/** How many leading `initialMessages` the session file already holds; the runtime writes the rest. Absent: all but the last. */
	readonly historyMessages?: number;
	/** The child's tools; the runtime refuses a request with none. */
	readonly tools: readonly RustRunToolDeclaration[];
	readonly endpoint: RustModelEndpointConfig;
	/** The host's `model.stream` port sends every model request. */
	readonly modelTransport: "host";
	/** The model of a `model.stream` call, as the host's registry names it. */
	readonly hostModel: { readonly provider: string; readonly id: string; readonly api: string };
	/** The thinking level of a `model.stream` call; absent: the model's default. */
	readonly thinking?: string;
	readonly maxRequests: number;
	readonly sessionDir?: string;
	readonly sessionId?: string;
	readonly goal?: string;
	readonly autoCompactTokens?: number;
	readonly prefixStagger?: RustPrefixStagger;
	readonly texts?: RustLoopTexts;
}

export interface RustPoolExecutorOptions {
	readonly env?: NodeJS.ProcessEnv;
	readonly maxConcurrency?: number;
	readonly shellConcurrency?: number;
	/** Resolves a run's limits for the model its run host's session chose; absent: the defaults of `hostedRunInputs`. */
	readonly runInputs?: (run: ChildRun, model: Model<Api>) => HostedRunInputs;
	/** The parent session a run host takes its environment and resources from. */
	readonly runHostParent: (run: ChildRun) => Promise<RunHostParent> | RunHostParent;
	/** Where `host_call` frames are served; a registry of this pool's own when absent. */
	readonly hostPorts?: HostPortRegistry;
}

/** Token counts from the runtime; its cost, when the run is hosted, is what the host's replies billed (the runtime counts tokens only). */
export function toUsage(raw: RustTokenUsage | undefined, cost?: Usage["cost"]): Usage {
	if (!raw) return { ...emptyUsage(), ...(cost ? { cost } : {}) };
	return {
		input: raw.input,
		output: raw.output,
		cacheRead: raw.cacheRead,
		cacheWrite: raw.cacheWrite,
		totalTokens: raw.totalTokens,
		cost: cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}
