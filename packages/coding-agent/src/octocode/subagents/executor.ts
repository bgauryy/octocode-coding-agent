import path from "node:path";
import { envInt } from "@octocodeai/octocode-common/env";
import { getCliInvocation, getPackageDir, isBunBinary } from "../../config.ts";
import { childHookMode } from "../shared/hook-mode.ts";
import { ChildGateBridge, type ChildGateBridgeOptions } from "./pool/gate-bridge.ts";
import { PooledSessionSink, type PooledSessionSinkOptions } from "./pool/session-sink.ts";
import { ShellSemaphore } from "./pool/shell-semaphore.ts";
import { STARTUP_RETRY_DELAY_MS, StartupError, type SubagentOutcome } from "./process/outcome.ts";
import { runChild } from "./process/run-child.ts";
import type { ChildRun } from "./process/run-phase.ts";
import { type AgentProfile, profileSelectsBrowser } from "./profiles.ts";
import type { TaskServers } from "./task-servers.ts";

/** Environment override selecting the subagent execution engine (`auto`, `rust-pool`, `node-pool`, `process`). */
export const SUBAGENT_ENGINE_ENV = "OCTOCODE_SUBAGENT_ENGINE";

const SUBAGENT_ENGINE_MODES = ["auto", "rust-pool", "node-pool", "process"] as const;
export type SubagentEngineMode = (typeof SUBAGENT_ENGINE_MODES)[number];
type ConcreteSubagentEngine = Exclude<SubagentEngineMode, "auto">;

/** Seconds (0-600) a child that keeps crashing while loading its code is started again for. */
export const STARTUP_RETRY_ENV = "OCTOCODE_SUBAGENT_STARTUP_RETRY_SECONDS";

/**
 * The default of `STARTUP_RETRY_ENV` for a child that runs the source tree: long enough to outlast a peer's edit that
 * leaves a file half-saved for a while (several saves, a formatter run). A bundled child gets no extra starts: its
 * code does not change under it, so the one retry below is all a second start can fix.
 */
const SOURCE_STARTUP_RETRY_MS = 30_000;

/** Built-in research MCP server that Stage 1 pooled workers execute natively without external MCP child processes. */
const BUILTIN_RESEARCH_MCP_SERVER = "octocode";

/** Waits `ms` between two starts; a stop (`signal`) must end the wait at once. A test passes its own. */
export type StartupPause = (ms: number, signal: AbortSignal | undefined) => Promise<void>;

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

/**
 * Whether `cli` invokes Octocode's own standard CLI entry (`src/cli.ts`, `dist/bundle/cli.js` or compiled Bun binary)
 * rather than a scripted stand-in binary installed by a test harness.
 */
function usesStandardCliEntry(
	cli: { readonly command: string; readonly prefix: readonly string[] } = getCliInvocation(),
): boolean {
	if (isBunBinary && cli.prefix.length === 0) return true;
	const entry = cli.prefix[cli.prefix.length - 1];
	if (!entry) return false;
	const packageDir = getPackageDir();
	const resolved = path.resolve(entry);
	return (
		resolved === path.resolve(packageDir, "src", "cli.ts") ||
		resolved === path.resolve(packageDir, "dist", "bundle", "cli.js")
	);
}

/**
 * Whether `run` qualifies for pooled execution (`rust-pool` / `node-pool`) in Stage 1 `"auto"` mode:
 * - Standard CLI entry (scripted test stand-ins stay on `process`).
 * - Non-isolated (`!identity.isolation`; isolated worktree workers join in Stage 4).
 * - `lean: true` or `readOnly: true` profile (write-capable full profiles stay on `process` in Stage 1).
 * - No browser or desktop control capabilities.
 * - Hooks disabled (`hooks === "off"`).
 * - No custom MCP servers beyond the built-in `octocode` research server.
 */
export function isPoolEligibleRun(
	run: ChildRun,
	cli: { readonly command: string; readonly prefix: readonly string[] } = getCliInvocation(),
): boolean {
	if (!usesStandardCliEntry(cli)) return false;
	const { profile, identity } = run;
	if (identity.isolation) return false;
	if (!profile?.lean && !profile?.readOnly) return false;
	if (profile.headless === false || profileSelectsBrowser(profile)) return false;
	if (profile.permissions?.includes("desktop.control") || (identity.desktopApps?.length ?? 0) > 0) return false;
	const hooks = identity.hooks ?? childHookMode(profile.hooks);
	if (hooks !== "off") return false;
	if (identity.mcpServers && Object.keys(identity.mcpServers).length > 0) return false;
	if (identity.mcpNamed?.some((server) => server !== BUILTIN_RESEARCH_MCP_SERVER)) return false;
	if (identity.mcpOnly?.some((server) => server !== BUILTIN_RESEARCH_MCP_SERVER)) return false;
	return true;
}

/** Strategy contract implemented by `RpcProcessExecutor`, `RustPoolExecutor` (`T3`), and `NodePoolExecutor` (`T4`). */
export interface SubagentExecutor {
	readonly kind: ConcreteSubagentEngine;
	available?(): boolean;
	execute(run: ChildRun, wait?: StartupPause): Promise<SubagentOutcome>;
	close?(): Promise<void> | void;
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
	readonly rustPool?: SubagentExecutor;
	readonly nodePool?: SubagentExecutor;
	readonly processExecutor?: SubagentExecutor;
}

/**
 * Selects the execution engine per `ChildRun`:
 * - `"process"` always dispatches to `RpcProcessExecutor`.
 * - `"rust-pool"` / `"node-pool"` require that pool to be registered and `available()`, failing loudly when explicitly
 *   requested and unavailable, while still routing isolated / custom-hook / custom-MCP runs safely when needed.
 * - `"auto"` routes `isPoolEligibleRun(run)` runs to `rust-pool` -> `node-pool` -> `process`, and everything else to `process`.
 */
export class SubagentRouter {
	#configuredMode: SubagentEngineMode | undefined;
	#rustPool: SubagentExecutor | undefined;
	#nodePool: SubagentExecutor | undefined;
	readonly #processExecutor: SubagentExecutor;
	readonly #env: NodeJS.ProcessEnv | undefined;

	constructor(options: SubagentRouterOptions = {}) {
		this.#configuredMode = options.mode;
		this.#rustPool = options.rustPool;
		this.#nodePool = options.nodePool;
		this.#processExecutor = options.processExecutor ?? new RpcProcessExecutor();
		this.#env = options.env;
	}

	setConfiguredMode(mode: SubagentEngineMode | undefined): void {
		this.#configuredMode = mode;
	}

	registerPool(executor: SubagentExecutor): void {
		if (executor.kind === "rust-pool") this.#rustPool = executor;
		else if (executor.kind === "node-pool") this.#nodePool = executor;
	}

	/** Decide which concrete executor handles `run`. */
	select(
		run: ChildRun,
		cli: { readonly command: string; readonly prefix: readonly string[] } = getCliInvocation(),
	): SubagentExecutor {
		const mode = resolveSubagentEngineMode(this.#configuredMode, this.#env ?? process.env);
		if (mode === "process") return this.#processExecutor;
		if (mode === "rust-pool") {
			if (!this.#rustPool || this.#rustPool.available?.() === false) {
				throw new Error("Subagent engine `rust-pool` was requested, but the Rust agent pool is not available.");
			}
			return isPoolEligibleRun(run, cli) ? this.#rustPool : this.#processExecutor;
		}
		if (mode === "node-pool") {
			if (!this.#nodePool || this.#nodePool.available?.() === false) {
				throw new Error("Subagent engine `node-pool` was requested, but the Node worker pool is not available.");
			}
			return isPoolEligibleRun(run, cli) ? this.#nodePool : this.#processExecutor;
		}
		if (!isPoolEligibleRun(run, cli)) return this.#processExecutor;
		if (this.#rustPool && this.#rustPool.available?.() !== false) return this.#rustPool;
		if (this.#nodePool && this.#nodePool.available?.() !== false) return this.#nodePool;
		return this.#processExecutor;
	}

	/** Whether a planned run will dispatch to a live pool (`rust-pool` or `node-pool`) and therefore use `poolSlots`. */
	willDispatchToPool(
		profile: AgentProfile | undefined,
		options: {
			readonly isolate?: boolean;
			readonly hooks?: ChildRun["identity"]["hooks"];
			readonly apps?: readonly string[];
			readonly taskServers?: Pick<TaskServers, "servers" | "only" | "named">;
		} = {},
		cli: { readonly command: string; readonly prefix: readonly string[] } = getCliInvocation(),
	): boolean {
		const probe: ChildRun = {
			task: "",
			args: [],
			cwd: "",
			profile,
			identity: {
				id: "probe",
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

	execute(run: ChildRun, wait: StartupPause = pause): Promise<SubagentOutcome> {
		return this.select(run).execute(run, wait);
	}

	async close(): Promise<void> {
		await Promise.all([this.#rustPool?.close?.(), this.#nodePool?.close?.(), this.#processExecutor.close?.()]);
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

let sharedShellSemaphore = new ShellSemaphore();

/** Process-wide shell concurrency semaphore shared across pooled subagent tool executions. */
export function pooledShellSemaphore(): ShellSemaphore {
	return sharedShellSemaphore;
}

export function setPooledShellSemaphore(semaphore: ShellSemaphore | undefined): ShellSemaphore {
	sharedShellSemaphore = semaphore ?? new ShellSemaphore();
	return sharedShellSemaphore;
}

export interface PooledRunHarness {
	readonly bridge: ChildGateBridge;
	readonly sink: PooledSessionSink;
	close(): Promise<void>;
}

/** Compose an isolated `ChildGateBridge` + `PooledSessionSink` pair for one pooled `ChildRun`. */
export function openPooledRunHarness(
	run: Pick<ChildRun, "cwd" | "identity" | "profile" | "host">,
	options?: {
		readonly bridge?: Omit<ChildGateBridgeOptions, "cwd" | "identity" | "profile" | "host">;
		readonly sink?: Omit<PooledSessionSinkOptions, "cwd" | "identity">;
	},
): PooledRunHarness {
	const bridge = new ChildGateBridge({
		cwd: run.cwd,
		identity: run.identity,
		profile: run.profile,
		host: run.host,
		...options?.bridge,
	});
	const sink = new PooledSessionSink({
		cwd: run.cwd,
		identity: run.identity,
		...options?.sink,
	});
	return {
		bridge,
		sink,
		async close(): Promise<void> {
			bridge.close();
			await sink.close();
		},
	};
}
