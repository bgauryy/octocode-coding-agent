import type { Api, Model } from "@octocodeai/octocode-ai";
import type { HostCall, HostCancel } from "@octocodeai/octocode-contracts/host-ports";
import type { SharedRuntime } from "../../../core/rust-core/shared-runtime.ts";
import type { RustCacheFacts, RustModelEndpointConfig, RustTokenUsage } from "../../../core/rust-core/napi-bridge.ts";
import type { SubagentOutcome } from "../process/outcome.ts";
import type { RunHostParent } from "../run-host/session.ts";
import type { ChildRun } from "../process/run-phase.ts";

export type { RustCacheFacts };

/** Waits `ms` between two starts; a stop (`signal`) must end the wait at once. */
export type StartupPause = (ms: number, signal: AbortSignal | undefined) => Promise<void>;

type ConcreteSubagentEngine = "rust-pool" | "process";

/** Strategy contract implemented by `RpcProcessExecutor` and `RustPoolExecutor`. */
export interface SubagentExecutor {
	readonly kind: ConcreteSubagentEngine;
	available?(): boolean;
	execute(run: ChildRun, wait?: StartupPause): Promise<SubagentOutcome>;
	/** The cache ledger entry of agent `agentId`'s live run, when the executor keeps one. */
	cacheFacts?(agentId: string): RustCacheFacts | undefined;
	close?(): Promise<void> | void;
}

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
			readonly usage: RustTokenUsage;
			readonly error?: string;
			readonly requests: number;
			readonly exposed: boolean;
			readonly cancelled: boolean;
			/** The pool was full (running and pending children at their limits): the run was refused before it started. */
			readonly overloaded?: boolean;
			readonly sessionFile?: string;
			/** The run's cache ledger entry, when it made a request or continued an earlier one. */
			readonly cache?: RustCacheFacts;
	  };

/** Mirrors `CacheState` in `rpc.rs`: the runtime's rule applied to `RustCacheFacts` at one time. */
export interface RustCacheState {
	readonly state: "warm" | "cold" | "unknown";
	/** When a warm cache turns cold (epoch ms); only when warm. */
	readonly warmUntilMs?: number;
	readonly remainingMs?: number;
	/** Prompt tokens of the last request: the prefix a follow-up reads warm or rewrites cold. */
	readonly cachedPrefixTokens: number;
	readonly coldCause?: "expired" | "no_cache_activity" | "model_changed" | "key_changed" | "compacted";
}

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
	/** The error result of a tool call cut off by the output limit. */
	readonly truncatedTurn?: string;
	/** The error result of a call to a tool the run does not have. */
	readonly unknownTool?: string;
}

/** What the runtime needs to know about a child's runs besides what its session builds: the endpoint naming its model, the stagger, the cache clock and the loop texts. */
export interface ChildRunInputs {
	/** Names the provider, the model and the cache settings; the child's session sends the requests, so its url is never requested. */
	readonly endpoint: RustModelEndpointConfig;
	/** Present only for a run that waits for its siblings' cache entry; absent: the loop never waits. */
	readonly prefixStagger?: RustPrefixStagger;
	/** Lifetime of the history entry the run's requests write (the cache ledger's clock); absent: unknown. */
	readonly cacheLifetimeMs?: number;
	readonly texts?: RustLoopTexts;
}

export interface RustPoolExecutorOptions {
	readonly env?: NodeJS.ProcessEnv;
	/** How many runs may run at once, read when the runtime's pool starts; absent: the environment or `DEFAULT_MAX_POOL_SUBAGENTS`. */
	readonly maxConcurrency?: number | (() => number);
	/** How many shell commands the runtime's own tools may run at once, read with `maxConcurrency`; absent: bounded by host capacity (`maxShellConcurrency`) and `maxConcurrency`. */
	readonly shellConcurrency?: number | (() => number);
	/** Resolves a run's limits for the model its child session chose; absent: the defaults of `childRunInputs`. */
	readonly runInputs?: (run: ChildRun, model: Model<Api>) => ChildRunInputs;
	/** The parent session a child's session takes its environment and resources from. */
	readonly runHostParent: (run: ChildRun) => Promise<RunHostParent> | RunHostParent;
	/** The runtime this pool starts its runs in; absent: one of its own (it shuts down when the pool closes). */
	readonly runtime?: SharedRuntime;
}
