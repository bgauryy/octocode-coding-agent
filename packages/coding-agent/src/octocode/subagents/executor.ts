import { envInt } from "@octocodeai/octocode-common/env";
import { getCliInvocation } from "../../config.ts";
import { RustRuntimeMissingError } from "../../core/rust-core/napi-bridge.ts";
import { processRuntime } from "../../core/rust-core/shared-runtime.ts";
import { isPoolEligible, isPoolEligibleRun, type PoolRouteFacts, routeFactsOf } from "./pool/eligibility.ts";
import { maxPoolSubagents, maxShellConcurrency } from "./concurrency.ts";
import { childRunInputs } from "./pool/run-limits.ts";
import { RustPoolExecutor } from "./pool/rust-pool.ts";
import type {
	RustCacheFacts,
	RustPoolExecutorOptions,
	StartupPause,
	SubagentExecutor,
} from "./pool/rust-pool-types.ts";
import { defaultRunHostParent } from "./run-host/default-parent.ts";
import { STARTUP_RETRY_DELAY_MS, StartupError, type SubagentOutcome } from "./process/outcome.ts";
import { runChild } from "./process/run-child.ts";
import type { ChildRun } from "./process/run-phase.ts";
import type { AgentProfile } from "./profiles.ts";

/** Environment override selecting the subagent execution engine (`auto` or `process`). */
export const SUBAGENT_ENGINE_ENV = "OCTOCODE_SUBAGENT_ENGINE";

const SUBAGENT_ENGINE_MODES = ["auto", "process"] as const;
export type SubagentEngineMode = (typeof SUBAGENT_ENGINE_MODES)[number];

/** Seconds (0-600) a child that keeps crashing while loading its code is started again for. */
export const STARTUP_RETRY_ENV = "OCTOCODE_SUBAGENT_STARTUP_RETRY_SECONDS";

/**
 * The default of `STARTUP_RETRY_ENV` for a child that runs the source tree: long enough to outlast a peer's edit that
 * leaves a file half-saved for a while (several saves, a formatter run). A bundled child gets no extra starts: its
 * code does not change under it, so the one retry below is all a second start can fix.
 */
const SOURCE_STARTUP_RETRY_MS = 30_000;

export { isPoolEligibleRun };
export type { StartupPause, SubagentExecutor };

/** Resolves after `ms`, or early when `signal` aborts (a user stop must not wait out the delay). */
export const pause: StartupPause = (ms, signal) =>
	new Promise((resolve) => {
		if (signal?.aborted) {
			resolve();
			return;
		}
		const done = () => {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		};
		const timer = setTimeout(done, ms);
		signal?.addEventListener("abort", done, { once: true });
	});

/** Whether a child started with `prefix` loads TypeScript source (`src/cli.ts` through the source resolver). */
const runsSource = (prefix: readonly string[]): boolean => prefix.some((arg) => /\.[cm]?ts$/.test(arg));

/** How long, in total, the starts after the first one may wait: `STARTUP_RETRY_ENV`, else the default for the child's entry. */
function startupRetryBudgetMs(prefix: readonly string[], env: NodeJS.ProcessEnv = process.env): number {
	const seconds = envInt(env, STARTUP_RETRY_ENV, -1, { max: 600 });
	if (seconds >= 0) return seconds * 1000;
	return runsSource(prefix) ? SOURCE_STARTUP_RETRY_MS : 0;
}

/** Parse and validate an engine mode string (`auto` when empty/unset). */
export function parseSubagentEngineMode(raw: string | undefined): SubagentEngineMode {
	const trimmed = raw?.trim().toLowerCase();
	if (!trimmed) return "auto";
	if ((SUBAGENT_ENGINE_MODES as readonly string[]).includes(trimmed)) return trimmed as SubagentEngineMode;
	throw new Error(
		`Invalid ${SUBAGENT_ENGINE_ENV} value ${JSON.stringify(raw)}; expected one of ${SUBAGENT_ENGINE_MODES.join(", ")}.`,
	);
}

/** Resolve the effective engine mode (`OCTOCODE_SUBAGENT_ENGINE` wins over settings, else `auto`). */
export function resolveSubagentEngineMode(
	configured?: SubagentEngineMode,
	env: NodeJS.ProcessEnv = process.env,
): SubagentEngineMode {
	const override = env[SUBAGENT_ENGINE_ENV]?.trim();
	if (override) return parseSubagentEngineMode(override);
	return configured ?? "auto";
}

/** Existing cold-process RPC child executor (`runChild` + source-load `StartupError` backoff). */
class RpcProcessExecutor implements SubagentExecutor {
	readonly kind = "process" as const;

	available(): boolean {
		return true;
	}

	async execute(run: ChildRun, wait: StartupPause = pause): Promise<SubagentOutcome> {
		const { signal } = run;
		const budget = startupRetryBudgetMs(getCliInvocation().prefix);
		let waited = 0;
		let delay = STARTUP_RETRY_DELAY_MS;
		for (;;) {
			try {
				return await runChild(run);
			} catch (error) {
				if (!(error instanceof StartupError) || !error.retryable || signal?.aborted) throw error;
				const left = budget - waited;
				if (waited > 0 && left <= 0) throw error;
				const ms = waited === 0 ? delay : Math.min(delay, left);
				await wait(ms, signal);
				if (signal?.aborted) throw new Error("Subagent cancelled", { cause: error });
				waited += ms;
				delay *= 2;
			}
		}
	}
}

export interface SubagentRouterOptions {
	readonly mode?: SubagentEngineMode;
	readonly env?: NodeJS.ProcessEnv;
	/** The Rust pool; absent with `processExecutor` set (a test seam with no pool), else the product's own. */
	readonly rustPool?: SubagentExecutor;
	readonly processExecutor?: SubagentExecutor;
	/** The parent session the product's pool boots each child session from; absent: the process's own. */
	readonly runHostParent?: RustPoolExecutorOptions["runHostParent"];
}

/**
 * Selects the execution engine per `ChildRun`:
 * - `"process"` always dispatches to `RpcProcessExecutor`.
 * - `"auto"` runs a `isPoolEligible` run in the Rust pool (the child's real session, in this process, its runs
 *   sequenced by the Rust runtime) and every other run (browser, desktop, scripted CLI) in its own process. An eligible run with the Rust addon missing is a
 *   start-up error naming `yarn build:rust`, not a silent process run. A run the pool takes is never rerun as a
 *   process: the lane probe (`willDispatchToPool`) and `select` ask the same predicate of the same facts.
 */
export class SubagentRouter {
	#configuredMode: SubagentEngineMode | undefined;
	#rustPool: SubagentExecutor | undefined;
	/** How many pooled runs may run at once (`maxPoolSubagents`); read when the pool starts. */
	#poolLimit: (() => number) | undefined;
	readonly #processExecutor: SubagentExecutor;
	readonly #env: NodeJS.ProcessEnv | undefined;

	constructor(options: SubagentRouterOptions = {}) {
		this.#configuredMode = options.mode;
		const isDefaultProduction =
			options.rustPool === undefined &&
			options.processExecutor === undefined &&
			options.runHostParent === undefined &&
			options.mode === undefined &&
			options.env === undefined;
		const resolveMaxConcurrency = () => this.#poolLimit?.() ?? maxPoolSubagents(options.env ?? process.env);
		const runtime = isDefaultProduction
			? processRuntime(() => {
					const maxConcurrency = resolveMaxConcurrency();
					return {
						maxConcurrency,
						shellConcurrency: Math.min(maxConcurrency, maxShellConcurrency(process.env)),
					};
				})
			: undefined;
		this.#rustPool =
			options.rustPool ??
			(options.processExecutor === undefined
				? new RustPoolExecutor({
						env: options.env,
						runtime,
						runHostParent: options.runHostParent ?? defaultRunHostParent,
						runInputs: (run, model) => childRunInputs(run, model),
						maxConcurrency: resolveMaxConcurrency,
					})
				: undefined);
		this.#processExecutor = options.processExecutor ?? new RpcProcessExecutor();
		this.#env = options.env;
	}

	configureSession(mode: SubagentEngineMode | undefined, poolLimit?: () => number): void {
		this.#configuredMode = mode;
		this.#poolLimit = poolLimit;
	}

	setConfiguredMode(mode: SubagentEngineMode | undefined): void {
		this.#configuredMode = mode;
	}

	registerPool(executor: SubagentExecutor): void {
		if (executor.kind === "rust-pool") this.#rustPool = executor;
	}

	/** The pool when the facts send a run to it in this mode, else undefined (a process runs it). The one routing decision. */
	#poolFor(
		facts: PoolRouteFacts,
		cli: { readonly command: string; readonly prefix: readonly string[] },
	): SubagentExecutor | undefined {
		const mode = resolveSubagentEngineMode(this.#configuredMode, this.#env ?? process.env);
		const pool = this.#rustPool;
		return mode === "process" || !pool || !isPoolEligible(facts, cli) ? undefined : pool;
	}

	/**
	 * Decide which concrete executor handles `run`. Throws `RustRuntimeMissingError` for a run the pool would take when
	 * the Rust addon is not built.
	 */
	select(
		run: ChildRun,
		cli: { readonly command: string; readonly prefix: readonly string[] } = getCliInvocation(),
	): SubagentExecutor {
		const pool = this.#poolFor(routeFactsOf(run), cli);
		if (!pool) return this.#processExecutor;
		if (pool.available?.() === false) throw new RustRuntimeMissingError();
		return pool;
	}

	/**
	 * Whether a planned run will dispatch to the live Rust pool and therefore use its slot lane. A real run always has
	 * the parent's relay host, so a probe has a parent session.
	 */
	willDispatchToPool(
		profile: AgentProfile | undefined,
		options: {
			/** Desktop apps the task asked to control. */
			readonly apps?: readonly string[];
			/** The child relays its dialogs to the parent's UI. */
			readonly relay?: boolean;
		} = {},
		cli: { readonly command: string; readonly prefix: readonly string[] } = getCliInvocation(),
	): boolean {
		const pool = this.#poolFor(
			{ profile, desktopApps: options.apps, relay: options.relay, hasParentSession: true },
			cli,
		);
		return pool !== undefined && pool.available?.() !== false;
	}

	async execute(run: ChildRun, wait: StartupPause = pause): Promise<SubagentOutcome> {
		return this.select(run).execute(run, wait);
	}

	/** The cache ledger entry of agent `agentId`'s live run in the Rust pool; undefined when it has none. */
	cacheFacts(agentId: string): RustCacheFacts | undefined {
		return this.#rustPool?.cacheFacts?.(agentId);
	}

	async close(): Promise<void> {
		await Promise.all([this.#rustPool?.close?.(), this.#processExecutor.close?.()]);
	}
}

let sharedRouter = new SubagentRouter();

/** Process-wide router used by `runSubagent`; tests may replace or reset it via `setSubagentRouter`. */
export function defaultSubagentRouter(): SubagentRouter {
	return sharedRouter;
}

export function setSubagentRouter(router: SubagentRouter | undefined): SubagentRouter {
	sharedRouter = router ?? new SubagentRouter();
	return sharedRouter;
}
