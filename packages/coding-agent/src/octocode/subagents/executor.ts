import { envInt } from "@octocodeai/octocode-common/env";
import { getCliInvocation } from "../../config.ts";
import { RustRuntimeMissingError } from "../../core/rust-core/napi-bridge.ts";
import { isPoolEligibleRun } from "./pool/eligibility.ts";
import { compactionLimitsOf, hostedRunInputs, type PoolSessionContext } from "./pool/run-limits.ts";
import { RustPoolExecutor } from "./pool/rust-pool.ts";
import type { RustPoolExecutorOptions, StartupPause, SubagentExecutor } from "./pool/rust-pool-types.ts";
import { PoolUnsupportedRunError } from "./pool/unsupported-run.ts";
import { defaultRunHostParent } from "./run-host/parent.ts";
import { STARTUP_RETRY_DELAY_MS, StartupError, type SubagentOutcome } from "./process/outcome.ts";
import { runChild } from "./process/run-child.ts";
import type { ChildRun } from "./process/run-phase.ts";
import type { AgentProfile } from "./profiles.ts";
import type { TaskServers } from "./task-servers.ts";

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

/** Stands for the parent's relay host in a probe: routing only asks whether a run has one. */
const PROBE_HOST = {} as NonNullable<ChildRun["host"]>;

export interface SubagentRouterOptions {
	readonly mode?: SubagentEngineMode;
	readonly env?: NodeJS.ProcessEnv;
	/** The Rust pool; absent with `processExecutor` set (a test seam with no pool), else the product's own. */
	readonly rustPool?: SubagentExecutor;
	readonly processExecutor?: SubagentExecutor;
	readonly sessionContext?: PoolSessionContext;
	/** The parent session the product's pool boots each run host from; absent: the process's own. */
	readonly runHostParent?: RustPoolExecutorOptions["runHostParent"];
}

/**
 * Selects the execution engine per `ChildRun`:
 * - `"process"` always dispatches to `RpcProcessExecutor`.
 * - `"auto"` runs a `isPoolEligibleRun(run)` run in the Rust pool (the child's real session, served by a run host) and
 *   every other run (browser, desktop, messageable team child, scripted CLI) in its own process. An eligible run with
 *   the Rust addon missing is a start-up error naming `yarn build:rust`, not a silent process run.
 */
export class SubagentRouter {
	#configuredMode: SubagentEngineMode | undefined;
	#rustPool: SubagentExecutor | undefined;
	#sessionContext: PoolSessionContext | undefined;
	readonly #processExecutor: SubagentExecutor;
	readonly #env: NodeJS.ProcessEnv | undefined;

	constructor(options: SubagentRouterOptions = {}) {
		this.#configuredMode = options.mode;
		this.#sessionContext = options.sessionContext;
		this.#rustPool =
			options.rustPool ??
			(options.processExecutor === undefined
				? new RustPoolExecutor({
						runHostParent: options.runHostParent ?? defaultRunHostParent,
						runInputs: (run, model) => hostedRunInputs(run, model, this.#sessionContext),
					})
				: undefined);
		this.#processExecutor = options.processExecutor ?? new RpcProcessExecutor();
		this.#env = options.env;
	}

	bindSessionContext(ctx: PoolSessionContext | undefined): void {
		this.#sessionContext = ctx;
	}

	configureSession(
		mode: SubagentEngineMode | undefined,
		getSettings?: () => { readonly limits?: unknown } | undefined,
	): void {
		this.#configuredMode = mode;
		this.#sessionContext = {
			...this.#sessionContext,
			getCompactionLimits: (model) => compactionLimitsOf(getSettings?.(), model),
		};
	}

	setConfiguredMode(mode: SubagentEngineMode | undefined): void {
		this.#configuredMode = mode;
	}

	registerPool(executor: SubagentExecutor): void {
		if (executor.kind === "rust-pool") this.#rustPool = executor;
	}

	/**
	 * Decide which concrete executor handles `run`. Throws `RustRuntimeMissingError` for a run the pool would take when
	 * the Rust addon is not built.
	 */
	select(
		run: ChildRun,
		cli: { readonly command: string; readonly prefix: readonly string[] } = getCliInvocation(),
	): SubagentExecutor {
		const mode = resolveSubagentEngineMode(this.#configuredMode, this.#env ?? process.env);
		const pool = this.#rustPool;
		if (mode === "process" || !pool || !isPoolEligibleRun(run, cli)) return this.#processExecutor;
		if (pool.available?.() === false) throw new RustRuntimeMissingError();
		return pool;
	}

	/** Whether a planned run will dispatch to the live Rust pool and therefore use `poolSlots`. */
	willDispatchToPool(
		profile: AgentProfile | undefined,
		options: {
			readonly isolate?: boolean;
			readonly hooks?: ChildRun["identity"]["hooks"];
			readonly apps?: readonly string[];
			readonly taskServers?: Pick<TaskServers, "servers" | "only" | "named">;
			/** The team facts the real run's identity gets (`claimRun`, `run-identity.ts`): a messageable team child is a process child's. */
			readonly parentId?: string | undefined;
			readonly parentWaits?: boolean;
			/** The child relays its dialogs to the parent's UI; a real run always has the parent's relay host. */
			readonly relay?: boolean;
		} = {},
		cli: { readonly command: string; readonly prefix: readonly string[] } = getCliInvocation(),
	): boolean {
		const probe: ChildRun = {
			task: "",
			args: [],
			cwd: "",
			profile,
			host: PROBE_HOST,
			identity: {
				id: "probe",
				...(options.parentId ? { parentId: options.parentId } : {}),
				...(options.parentWaits ? { parentWaits: true } : {}),
				...(options.relay ? { relay: true } : {}),
				...(options.isolate ? { isolation: { path: "wt", repo: "repo", cwd: "wt" } } : {}),
				...(options.hooks ? { hooks: options.hooks } : {}),
				...(options.apps ? { desktopApps: options.apps } : {}),
				...(options.taskServers?.servers ? { mcpServers: options.taskServers.servers } : {}),
				...(options.taskServers?.only ? { mcpOnly: options.taskServers.only } : {}),
				...(options.taskServers?.named ? { mcpNamed: options.taskServers.named } : {}),
			},
			onProgress: () => undefined,
		};
		try {
			return this.select(probe, cli).kind !== "process";
		} catch {
			return false;
		}
	}

	async execute(run: ChildRun, wait: StartupPause = pause): Promise<SubagentOutcome> {
		const chosen = this.select(run);
		try {
			return await chosen.execute(run, wait);
		} catch (error) {
			// A run its run host cannot serve (for example, a command sandbox that is on) runs as a process.
			if (!(error instanceof PoolUnsupportedRunError)) throw error;
			return this.#processExecutor.execute(run, wait);
		}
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
