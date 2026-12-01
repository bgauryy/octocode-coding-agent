import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { Usage } from "@octocodeai/octocode-ai";
import { sharedClock } from "@octocodeai/octocode-common/clock";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { registerNativeFileLister } from "@octocodeai/octocode-common/tui-compat";
import { isRustCoreNapiAvailable, loadRustCoreNapi, type NapiPoolHandle } from "../../../core/rust-core/napi-bridge.ts";
import { hasRustCoreBinary, resolveRustCoreBinary } from "../../../core/rust-core/binary.ts";
import { registerNativeDescendantsProvider } from "../../shared/process-descendants.ts";
import { emptyUsage } from "../../shared/util.ts";
import { DEFAULT_MAX_POOL_SUBAGENTS } from "../concurrency.ts";
import { noAnswerError, type SubagentOutcome, USER_STOP } from "../process/outcome.ts";
import type { ChildRun } from "../process/run-phase.ts";
import { childSession } from "../process/session.ts";
import { ChildGateBridge } from "./gate-bridge.ts";
import { handlePoolGateAsk } from "./rust-pool-gate.ts";
import { closePoolSubprocess, spawnPoolSubprocess, tickPoolWatchdog } from "./rust-pool-subprocess.ts";
import {
	asReportStatus,
	type PoolEventFrame,
	type RustPoolExecutorOptions,
	type SubagentExecutor,
	toUsage,
} from "./rust-pool-types.ts";

// Use the Rust process-table lister for descendant lookups when the addon is loaded.
registerNativeDescendantsProvider(async (pid) => {
	const rows = await loadRustCoreNapi()?.listProcessDescendants(pid);
	return rows?.map(({ started, ...rest }) => ({
		...rest,
		started: typeof started === "number" ? String(Math.trunc(started)) : undefined,
	}));
});
// Use the Rust parallel walker for TUI @ file-index fallback when the addon is loaded.
registerNativeFileLister(async (root, maxEntries) => loadRustCoreNapi()?.listWorkspaceFiles(root, maxEntries));

/** How often active pooled runs are checked against their idle deadline. */
const POOL_WATCHDOG_INTERVAL_MS = 5_000;

interface ActivePoolRun {
	readonly run: ChildRun;
	readonly bridge: ChildGateBridge;
	usage: Usage;
	responded: boolean;
	working: boolean;
	lastActivityAt: number;
	stalling?: boolean;
	resolve: (outcome: SubagentOutcome) => void;
	reject: (error: Error) => void;
	cleanupAbort: () => void;
}

/**
 * Warm multiplexed Rust subagent pool executor (`octocode-core pool`), running `1..=256`
 * concurrent subagents in a single Rust process (`< 25 MB` baseline RSS + `< 4 KiB` per active run).
 */
export class RustPoolExecutor implements SubagentExecutor {
	readonly kind = "rust-pool" as const;
	readonly #binaryPath: string | undefined;
	readonly #env: NodeJS.ProcessEnv;
	readonly #maxConcurrency: number;
	readonly #shellConcurrency: number | undefined;
	readonly #resolveRunInputs: RustPoolExecutorOptions["resolveRunInputs"];
	readonly #executeHostTool: RustPoolExecutorOptions["executeHostTool"];
	readonly #planModeRefusal: RustPoolExecutorOptions["planModeRefusal"];
	readonly #hostGate: RustPoolExecutorOptions["hostGate"];
	readonly #active = new Map<string, ActivePoolRun>();
	#proc: ChildProcessWithoutNullStreams | undefined;
	/** In-process addon pool; used instead of the CLI subprocess unless `binaryPath` is explicit. */
	#napi: NapiPoolHandle | undefined;
	#poolPid: number | undefined;
	#readyPromise: Promise<number> | undefined;
	#stopWatchdog: (() => void) | undefined;
	#seq = 0;

	constructor(options: RustPoolExecutorOptions = {}) {
		this.#env = options.env ?? process.env;
		this.#binaryPath = options.binaryPath;
		this.#maxConcurrency = options.maxConcurrency ?? DEFAULT_MAX_POOL_SUBAGENTS;
		this.#shellConcurrency = options.shellConcurrency;
		this.#resolveRunInputs = options.resolveRunInputs;
		this.#executeHostTool = options.executeHostTool;
		this.#planModeRefusal = options.planModeRefusal;
		this.#hostGate = options.hostGate;
	}

	available(): boolean {
		if (!this.#resolveRunInputs) return false;
		if (this.#binaryPath) return true;
		if (isRustCoreNapiAvailable()) return true;
		return hasRustCoreBinary(this.#env);
	}

	async execute(run: ChildRun): Promise<SubagentOutcome> {
		if (!this.#resolveRunInputs) {
			throw new Error("RustPoolExecutor requires `resolveRunInputs` to supply model endpoint credentials.");
		}
		const inputs = await this.#resolveRunInputs(run);
		if (!inputs) {
			throw new Error(`RustPoolExecutor could not resolve model endpoint inputs for subagent ${run.identity.id}.`);
		}

		const pid = await this.#ensurePoolReady();
		run.onSpawn?.(pid);
		if (run.signal?.aborted) {
			run.exited?.();
			throw new Error("Subagent cancelled");
		}
		if (run.ready) {
			await run.ready();
			if (run.signal?.aborted) {
				run.exited?.();
				throw new Error("Subagent cancelled");
			}
		}

		this.#seq += 1;
		const runId = `${run.identity.runId ?? run.identity.id}-${this.#seq}`;
		const effectiveCwd = run.identity.isolation?.cwd ?? run.cwd;
		const bridge = new ChildGateBridge({
			cwd: effectiveCwd,
			identity: run.identity,
			profile: run.profile,
			host: run.host,
			...(this.#planModeRefusal ? { planModeRefusal: (call) => this.#planModeRefusal?.(run, call) } : {}),
			...(this.#hostGate ? { hostGate: (call) => this.#hostGate?.(run, call) } : {}),
		});
		const sessionTarget = childSession(run.identity);

		return new Promise<SubagentOutcome>((resolve, reject) => {
			const onAbort = () => {
				const entry = this.#active.get(runId);
				if (entry) {
					entry.working = false;
					run.workingChanged?.();
				}
				this.#send({
					type: "cancel_run",
					runId,
					userStop: run.signal?.reason === USER_STOP,
				});
			};
			run.signal?.addEventListener("abort", onAbort, { once: true });

			const activeEntry: ActivePoolRun = {
				run,
				bridge,
				usage: emptyUsage(),
				responded: false,
				working: true,
				lastActivityAt: Date.now(),
				resolve,
				reject,
				cleanupAbort: () => run.signal?.removeEventListener("abort", onAbort),
			};
			this.#active.set(runId, activeEntry);
			this.#ensureWatchdog();
			run.working?.(() => this.#active.get(runId)?.working ?? false);

			const started = this.#send({
				type: "start_run",
				run: {
					runId,
					lease: bridge.lease,
					systemPrompt: inputs.systemPrompt,
					initialMessages: [{ role: "user", content: run.task }],
					tools: inputs.tools ?? [],
					endpoint: inputs.endpoint,
					maxRequests: inputs.maxRequests ?? 160,
					sessionDir: sessionTarget.dir,
					sessionId: sessionTarget.id,
					...(run.identity.goal ? { goal: run.identity.goal } : {}),
				},
			});
			if (!started) {
				this.#active.delete(runId);
				activeEntry.cleanupAbort();
				bridge.close();
				this.#stopWatchdogIfIdle();
				reject(new Error("Rust agent pool is not running."));
			}
		});
	}

	async close(): Promise<void> {
		const napi = this.#napi;
		if (napi) {
			this.#napi = undefined;
			this.#readyPromise = undefined;
			this.#poolPid = undefined;
			// The event loop sees `null` after shutdown and settles any still-active runs.
			napi.shutdown();
			return;
		}
		const proc = this.#proc;
		if (!proc) return;
		this.#proc = undefined;
		this.#readyPromise = undefined;
		this.#poolPid = undefined;
		await closePoolSubprocess(proc);
	}

	#ensurePoolReady(): Promise<number> {
		if ((this.#proc || this.#napi) && this.#poolPid !== undefined) {
			return Promise.resolve(this.#poolPid);
		}
		if (this.#readyPromise) return this.#readyPromise;

		const addon = this.#binaryPath ? undefined : loadRustCoreNapi();
		if (addon) {
			const handle = new addon.NapiPoolHandle(this.#maxConcurrency, this.#shellConcurrency ?? null);
			this.#napi = handle;
			// The addon shares this process: its pid is ours, and there is no startup handshake.
			this.#poolPid = process.pid;
			void this.#driveNapiEvents(handle);
			return Promise.resolve(process.pid);
		}

		const bin = this.#binaryPath ?? resolveRustCoreBinary(this.#env);
		if (!bin) {
			return Promise.reject(new Error("Compiled `octocode-core` binary not found."));
		}

		const spawned = spawnPoolSubprocess({
			bin,
			maxConcurrency: this.#maxConcurrency,
			shellConcurrency: this.#shellConcurrency,
			env: this.#env,
			onFrame: (frame) => this.#handleFrame(frame),
			onStartupFailed: (proc) => {
				if (this.#proc === proc) {
					this.#proc = undefined;
					this.#poolPid = undefined;
					this.#readyPromise = undefined;
				}
			},
			onClose: (proc, code) => {
				if (this.#proc === proc) {
					this.#proc = undefined;
					this.#poolPid = undefined;
					this.#readyPromise = undefined;
				}
				this.#rejectActiveRuns(new Error(`octocode-core pool exited unexpectedly (code=${code ?? "null"})`));
			},
		});
		this.#proc = spawned.proc;
		this.#readyPromise = spawned.ready.then((pid) => {
			this.#poolPid = pid;
			return pid;
		});
		return this.#readyPromise;
	}

	/** Awaits addon events without polling until the pool shuts down, then settles runs still active. */
	async #driveNapiEvents(handle: NapiPoolHandle): Promise<void> {
		let failure: Error | undefined;
		try {
			for (;;) {
				const line = await handle.nextEvent();
				if (line === null) break;
				let frame: PoolEventFrame;
				try {
					frame = JSON.parse(line) as PoolEventFrame;
				} catch {
					continue;
				}
				this.#handleFrame(frame);
			}
		} catch (error) {
			failure = error instanceof Error ? error : new Error(errorMessage(error));
		}
		if (this.#napi === handle) {
			this.#napi = undefined;
			this.#readyPromise = undefined;
			this.#poolPid = undefined;
		}
		this.#rejectActiveRuns(failure ?? new Error("Rust agent pool shut down."));
	}

	#rejectActiveRuns(crashError: Error): void {
		for (const [runId, entry] of this.#active) {
			this.#active.delete(runId);
			entry.cleanupAbort();
			entry.working = false;
			entry.run.workingChanged?.();
			entry.run.exited?.();
			entry.bridge.close();
			entry.reject(crashError);
		}
		this.#stopWatchdogIfIdle();
	}

	#handleFrame(frame: PoolEventFrame): void {
		switch (frame.type) {
			case "ready":
			case "pong":
			case "transcript_turn":
				return;
			case "progress": {
				const entry = this.#active.get(frame.runId);
				if (!entry) return;
				entry.lastActivityAt = Date.now();
				if (frame.usage) entry.usage = toUsage(frame.usage);
				const firstResponse = !entry.responded && frame.phase === "responding";
				if (firstResponse) entry.responded = true;
				try {
					entry.run.onProgress({
						usage: entry.usage,
						...(frame.phase === "tool_start" && frame.toolName ? { activity: `→ ${frame.toolName}` } : {}),
						...(frame.phase === "denied" ? { denied: true } : {}),
						...(firstResponse ? { responding: true } : {}),
					});
				} catch {
					// Display-only callback
				}
				return;
			}
			case "gate_ask": {
				void handlePoolGateAsk({
					ask: frame,
					active: this.#active.get(frame.runId),
					executeHostTool: this.#executeHostTool,
					send: (payload) => this.#send(payload),
				});
				return;
			}
			case "run_settled": {
				const entry = this.#active.get(frame.runId);
				if (!entry) return;
				this.#active.delete(frame.runId);
				this.#stopWatchdogIfIdle();
				entry.cleanupAbort();
				entry.working = false;
				entry.run.workingChanged?.();
				if (frame.exposed) entry.bridge.markExposed();
				entry.bridge.close();
				try {
					entry.run.settled?.();
				} catch {
					// Ignore
				}
				entry.run.exited?.();

				if (frame.cancelled && entry.run.signal?.aborted) {
					entry.reject(new Error("Subagent cancelled"));
					return;
				}
				const usage = toUsage(frame.usage);
				const outcome = asReportStatus(frame.outcome);
				const error = frame.error ?? (!frame.text.trim() ? noAnswerError(undefined) : undefined);
				entry.resolve({
					text: frame.text,
					...(outcome ? { outcome, outcomeSource: "first" as const } : {}),
					usage,
					...(error ? { error } : {}),
				});
			}
		}
	}

	#ensureWatchdog(): void {
		if (this.#stopWatchdog) return;
		this.#stopWatchdog = sharedClock.subscribe(
			(now) =>
				tickPoolWatchdog(
					this.#active,
					now,
					(payload) => this.#send(payload),
					() => this.#stopWatchdogIfIdle(),
				),
			{ everyMs: POOL_WATCHDOG_INTERVAL_MS },
		);
	}

	#stopWatchdogIfIdle(): void {
		if (this.#active.size > 0 || !this.#stopWatchdog) return;
		this.#stopWatchdog();
		this.#stopWatchdog = undefined;
	}

	#send(payload: Record<string, unknown>): boolean {
		if (this.#napi) {
			try {
				return this.#napi.sendCommand(JSON.stringify(payload));
			} catch {
				return false;
			}
		}
		const stdin = this.#proc?.stdin;
		if (!stdin || stdin.destroyed || stdin.writableEnded) return false;
		stdin.write(`${JSON.stringify(payload)}\n`);
		return true;
	}
}
