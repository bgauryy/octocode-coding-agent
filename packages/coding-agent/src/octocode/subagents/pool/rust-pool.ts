import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { isRustCoreNapiAvailable } from "../../../core/rust-core/napi-bridge.ts";
import { SharedRuntime } from "../../../core/rust-core/shared-runtime.ts";
import "./native-hooks.ts";
import { requestBudgetHistory } from "../budget-history.ts";
import { maxPoolSubagents, maxShellConcurrency } from "../concurrency.ts";
import type { SubagentOutcome } from "../process/outcome.ts";
import { StartGate, withStartSlot } from "../process/start-gate.ts";
import type { ChildRun } from "../process/run-phase.ts";
import { createChildHost, type ChildHost } from "../run-host/child.ts";
import { ChildRuns } from "./child-binding.ts";
import { childRunInputs } from "./run-limits.ts";
import { runSession } from "./run-session.ts";
import type { RustCacheFacts, RustPoolExecutorOptions, SubagentExecutor } from "./rust-pool-types.ts";

// Bound the synchronous work in a burst of session initializations. Release as soon as the
// host exists: Rust alone schedules the runs, including parents waiting on nested children.
const hostStarts = new StartGate(4);

/** One pooled child while it runs: its session, and what its runs in the runtime tell the pool. */
interface ActiveChild {
	readonly run: ChildRun;
	readonly host: ChildHost;
	readonly runs: ChildRuns;
}

/**
 * The Rust runtime's subagent pool (the in-process addon), running `1..=256` concurrent subagents. Every child is a real
 * session built in this process as a process child builds one in its own (its tools, hooks, permission pipeline and MCP
 * servers), running its task on its own agent, whose runs the runtime sequences in the `subagent` lane: the runtime owns
 * the one concurrency limit, the turn loop with parallel tool batches, the cache ledger and the wait for a sibling's cache
 * entry; the child's session owns its conversation file. A supervisor (`ChildSupervisor`) watches each one as it watches
 * a process child: progress, request budget, permission relay, watchdog and report.
 */
export class RustPoolExecutor implements SubagentExecutor {
	readonly kind = "rust-pool" as const;
	readonly #env: NodeJS.ProcessEnv | undefined;
	readonly #maxConcurrency: number | (() => number);
	readonly #shellConcurrency: number | (() => number) | undefined;
	readonly #runInputs: NonNullable<RustPoolExecutorOptions["runInputs"]>;
	readonly #runHostParent: RustPoolExecutorOptions["runHostParent"];
	readonly #active = new Map<string, ActiveChild>();
	readonly #runtime: SharedRuntime;
	#releaseRuntime: (() => void) | undefined;
	#seq = 0;
	#lifetime = new AbortController();

	constructor(options: RustPoolExecutorOptions) {
		this.#env = options.env;
		this.#maxConcurrency = options.maxConcurrency ?? maxPoolSubagents(options.env ?? process.env);
		this.#shellConcurrency = options.shellConcurrency;
		this.#runInputs = options.runInputs ?? ((run, model) => childRunInputs(run, model));
		this.#runHostParent = options.runHostParent;
		// Its own pool unless the process's runtime is handed in (`processRuntime`), which the main session shares.
		this.#runtime = options.runtime ?? new SharedRuntime(() => this.limits());
	}

	/** Whether the addon is built and loads. Without it no subagent can run in the pool. */
	available(): boolean {
		return isRustCoreNapiAvailable();
	}

	async execute(run: ChildRun): Promise<SubagentOutcome> {
		// The request budget is the supervisor's (`RequestBudget`): a resume continues the child's saved request count, and a
		// peer-resumed child with nothing left runs nothing, as a process child does.
		const closing = this.#lifetime.signal;
		let runs: ChildRuns | undefined;
		const signal = AbortSignal.any(run.signal ? [closing, run.signal] : [closing]);
		try {
			const history = await requestBudgetHistory(run.args, run.profile, run.identity, signal);
			if (history.exhausted) return history.exhausted;
			signal.throwIfAborted();
			this.#ensurePoolReady();
			this.#seq += 1;
			const runId = `${run.identity.runId ?? run.identity.id}-${this.#seq}`;
			const binding = new ChildRuns(this.#runtime, run, runSession(run), (model) => this.#runInputs(run, model));
			runs = binding;
			const host = await withStartSlot(
				signal,
				async () => {
					const parent = await this.#runHostParent(run);
					signal.throwIfAborted();
					return createChildHost(run, parent, binding);
				},
				hostStarts,
			);
			try {
				runs.bindModel(() => host.session.model);
				this.#active.set(runId, { run, host, runs });
				signal.throwIfAborted();
				run.onSpawn?.(process.pid);
				// The launcher's wait for a sibling's cache entry (`ready`) is not applied to a pooled run, neither here nor by the
				// supervisor: the runtime holds its first request itself (`prefixStagger` of its start request), so a child waits
				// at one gate, not two.
				const { ready: _launcherWait, ...pooled } = run;
				return await host.supervise(history, { ...pooled, signal });
			} finally {
				this.#active.delete(runId);
				await host.dispose();
			}
		} finally {
			// Always release the launcher's slot, even on a budget read, setup or disposal failure.
			runs?.dispose();
			run.exited?.();
		}
	}

	/**
	 * Queues `content` for the next request of pooled run `runId`; false when the run is unknown or has settled, or the
	 * pool is not running. `toolChoice: "none"` makes it the run's last word: its
	 * next request and every later one are made without tools.
	 */
	steer(runId: string, content: string, options: { readonly toolChoice?: "none" } = {}): boolean {
		const child = this.#deliverable(runId);
		if (!child) return false;
		void child.host.steer(content, options).catch((error: unknown) => this.#deliveryFailed("steer", runId, error));
		return true;
	}

	/** Queues `content` as a follow-up: another turn once pooled run `runId` would otherwise settle. */
	followUp(runId: string, content: string): boolean {
		const child = this.#deliverable(runId);
		if (!child) return false;
		void child.host.followUp(content).catch((error: unknown) => this.#deliveryFailed("follow-up", runId, error));
		return true;
	}

	/** The live child matching `runId` (its pool slot key, `identity.runId`, or `identity.id`). */
	#resolveActive(runId: string): ActiveChild | undefined {
		const direct = this.#active.get(runId);
		if (direct) return direct;
		let matched: ActiveChild | undefined;
		for (const child of this.#active.values()) {
			if (child.run.identity.runId === runId || child.run.identity.id === runId) matched = child;
		}
		return matched;
	}

	/** The live child of `runId` when the pool can still deliver to it: not closing, the runtime running. */
	#deliverable(runId: string): ActiveChild | undefined {
		if (this.#lifetime.signal.aborted || this.#runtime.handle === undefined) return undefined;
		return this.#resolveActive(runId);
	}

	/** A queued message the child never got: said once as a warning, never thrown into the caller that already moved on. */
	#deliveryFailed(kind: string, runId: string, error: unknown): void {
		process.emitWarning(`The ${kind} for pooled run ${runId} was not delivered: ${errorMessage(error)}`);
	}

	/** The cache ledger entry of agent `agentId`'s live run: what its replies reported so far, or the earlier run's facts it continues. */
	cacheFacts(agentId: string): RustCacheFacts | undefined {
		for (const child of this.#active.values()) if (child.run.identity.id === agentId) return child.runs.cacheFacts();
		return undefined;
	}

	async close(): Promise<void> {
		// Stop this executor's children even when the main session still owns the runtime.
		this.#lifetime.abort(new Error("Rust pool closed."));
		this.#lifetime = new AbortController();
		const release = this.#releaseRuntime;
		this.#releaseRuntime = undefined;
		release?.();
	}

	/** The limits the runtime is (or will be) started with: its concurrency, and the shell commands its own tools run at once. */
	limits(): { readonly maxConcurrency: number; readonly shellConcurrency: number } {
		const resolve = (limit: number | (() => number)): number => (typeof limit === "function" ? limit() : limit);
		const maxConcurrency = resolve(this.#maxConcurrency);
		// Default shell concurrency is bounded by host capacity (and never exceeds maxConcurrency) unless set explicitly.
		const defaultShell = Math.min(maxConcurrency, maxShellConcurrency(this.#env ?? process.env));
		return {
			maxConcurrency,
			shellConcurrency: this.#shellConcurrency === undefined ? defaultShell : resolve(this.#shellConcurrency),
		};
	}

	/** What the runtime counts now: runs holding a concurrency permit (never above its limit) and every run it holds, queued ones too; undefined before the pool starts. */
	runtime(): { readonly running: number; readonly active: number; readonly maxConcurrency: number } | undefined {
		const napi = this.#runtime.handle;
		return napi && { running: napi.runningRuns, active: napi.activeRuns, maxConcurrency: napi.maxConcurrency };
	}

	/** Starts the addon's pool on first use; throws `RustRuntimeMissingError` when the addon is not built. */
	#ensurePoolReady(): void {
		this.#runtime.ensure();
		this.#releaseRuntime ??= this.#runtime.acquire();
	}
}
