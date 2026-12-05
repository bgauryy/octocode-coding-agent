import { AsyncLocalStorage } from "node:async_hooks";
import type { RustCacheFacts } from "./napi-bridge.ts";
import type { SharedRuntime } from "./shared-runtime.ts";

/** What one run of a child session needs on start that a main-session run does not (the start request names it). */
export interface RuntimeStartExtras {
	/** The concurrency lane of the run; absent: the runtime's own lane of the agent. */
	readonly lane?: "main" | "subagent";
	/** Who the run is for: the agent id the runtime reports it under. */
	readonly agentId?: string;
	/** The prompt-cache key the cache ledger and the stagger share between siblings. */
	readonly promptCacheKey?: string;
	readonly cacheRetention?: string;
	/** The cache ledger's clock, and the facts an earlier run of the same agent saved (a resumed run continues them). */
	readonly cache?: { readonly lifetimeMs?: number; readonly prior?: RustCacheFacts };
	/** Present only for a run that waits for its siblings' cache entry before its first request. */
	readonly prefixStagger?: { readonly ttlMs: number; readonly maxWaitMs: number };
	/** Texts the runtime shows the model (`{tool}` and `{stopReason}` are filled by the runtime per call). */
	readonly texts?: { readonly truncatedTurn?: string; readonly unknownTool?: string };
}

/** What `run_settled` carried for one run. */
export interface RuntimeRunResult {
	/** The last text the model answered with. */
	readonly text: string;
	readonly requests: number;
	/** The run's cache ledger entry: what its replies reported, continuing the entry the run started from. */
	readonly cache?: RustCacheFacts;
	readonly cancelled: boolean;
	/** The runtime refused the run before it started because its running and pending children were at their limits. */
	readonly overloaded?: boolean;
	readonly error?: string;
}

/**
 * The binding of a child session's runs to the runtime that serves them: the code a child session runs (its
 * `session.prompt` and everything that follows) executes inside it, so its agent starts each run in this runtime
 * instead of the process's own, with the facts only the parent knows.
 */
export interface ChildRunBinding {
	/** The runtime the child's runs start in; its owner holds it open for as long as the child may run. */
	readonly runtime: SharedRuntime;
	/** The extras of the run that starts now (a second run of the same child continues the first one's cache facts). */
	start(): RuntimeStartExtras;
	/** The run exists in the runtime under `runId`. */
	claimed?(runId: string): void;
	/** The run ended; `result` is what the runtime reported for it, absent when the runtime went away under it. */
	ended?(runId: string, result: RuntimeRunResult | undefined): void;
}

const store = new AsyncLocalStorage<ChildRunBinding>();

/** Runs `fn` as the code of a child session bound to `binding`. */
export function withChildRun<T>(binding: ChildRunBinding, fn: () => T): T {
	return store.run(binding, fn);
}

/** The binding of the child session the calling code belongs to; undefined outside one (the main session's runs). */
export function currentChildRun(): ChildRunBinding | undefined {
	return store.getStore();
}

/** Runs `fn` outside every child session: the parent's own code (a report it handles, a run it starts) belongs to no child. */
export function outsideChildRun<T>(fn: () => T): T {
	return store.exit(fn);
}
