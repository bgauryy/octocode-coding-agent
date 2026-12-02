import { sharedClock } from "@octocodeai/octocode-common/clock";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { HostPortRegistry, HostRunScope } from "../../../core/rust-core/host-ports.ts";
import {
	isRustCoreNapiAvailable,
	type NapiPoolHandle,
	requireRustCoreNapi,
} from "../../../core/rust-core/napi-bridge.ts";
import "./native-hooks.ts";
import { emptyUsage } from "../../shared/util.ts";
import { DEFAULT_MAX_REQUESTS, RequestBudget } from "../budget.ts";
import { DEFAULT_MAX_POOL_SUBAGENTS } from "../concurrency.ts";
import { type SubagentOutcome, USER_STOP } from "../process/outcome.ts";
import type { ChildRun } from "../process/run-phase.ts";
import { childSession } from "../process/session.ts";
import { HostedRuns, type HostedStart, mirrorTranscript } from "./hosted-run.ts";
import { hostedRunInputs } from "./run-limits.ts";
import { type ActivePoolRun, applyProgressFrame, settleRunFrame } from "./rust-pool-frames.ts";
import { routeHostFrame } from "./rust-pool-host.ts";
import {
	type PoolCommandFrame,
	type PoolEventFrame,
	type RustPoolExecutorOptions,
	type SubagentExecutor,
} from "./rust-pool-types.ts";
import { tickPoolWatchdog } from "./rust-pool-watchdog.ts";

/** How often active pooled runs are checked against their idle deadline. */
const POOL_WATCHDOG_INTERVAL_MS = 5_000;

/**
 * The Rust runtime's subagent pool (the in-process addon), running `1..=256` concurrent subagents. Every run is served
 * by a run host: the child's real session, which runs its tools, hooks, permission pipeline and MCP servers and sends
 * its model requests. The runtime owns the loop, limits and the child's session file.
 */
export class RustPoolExecutor implements SubagentExecutor {
	readonly kind = "rust-pool" as const;
	readonly #maxConcurrency: number;
	readonly #shellConcurrency: number | undefined;
	readonly #runInputs: NonNullable<RustPoolExecutorOptions["runInputs"]>;
	readonly #runHostParent: RustPoolExecutorOptions["runHostParent"];
	readonly #hostPorts: HostPortRegistry;
	#hostedRuns: HostedRuns | undefined;
	readonly #hostRuns = new HostRunScope(); // this executor's run contexts only
	readonly #active = new Map<string, ActivePoolRun>();
	#napi: NapiPoolHandle | undefined;
	#stopWatchdog: (() => void) | undefined;
	#seq = 0;

	constructor(options: RustPoolExecutorOptions) {
		this.#maxConcurrency = options.maxConcurrency ?? DEFAULT_MAX_POOL_SUBAGENTS;
		this.#shellConcurrency = options.shellConcurrency;
		this.#runInputs = options.runInputs ?? ((run, model) => hostedRunInputs(run, model, undefined));
		this.#runHostParent = options.runHostParent;
		// A pool serves its own ports: another pool of the process must not share them.
		this.#hostPorts = options.hostPorts ?? new HostPortRegistry();
	}

	/** Whether the addon is built and loads. Without it no subagent can run in the pool. */
	available(): boolean {
		return isRustCoreNapiAvailable();
	}

	async execute(run: ChildRun): Promise<SubagentOutcome> {
		this.#ensurePoolReady();
		this.#seq += 1;
		const runId = `${run.identity.runId ?? run.identity.id}-${this.#seq}`;
		const sessionTarget = childSession(run.identity);
		// Host calls for this run execute in the async context the run started in.
		this.#hostRuns.begin(runId);
		const release = async (): Promise<void> => {
			await this.#endRun(runId);
			run.exited?.();
		};
		let hosted: HostedStart;
		try {
			hosted = await this.#hostedRunsOf().open(run, runId, sessionTarget, (model) => this.#runInputs(run, model));
		} catch (error) {
			await release();
			throw error;
		}
		run.onSpawn?.(process.pid);
		try {
			if (!run.signal?.aborted && run.ready) await run.ready();
			if (run.signal?.aborted) throw new Error("Subagent cancelled");
		} catch (error) {
			await release();
			throw error;
		}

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

			// A pooled run cannot ask its parent, and the loop stops itself at the hard limit: only the steer is the budget's.
			const soft = run.identity.maxRequests ?? run.profile?.maxRequests ?? DEFAULT_MAX_REQUESTS;
			const budget = new RequestBudget(
				soft,
				(message) => void this.steer(runId, message),
				() => {},
				0,
				{ canAsk: false },
			);
			const activeEntry: ActivePoolRun = {
				run,
				cost: hosted.cost,
				budget,
				replies: 0,
				toolsSinceReply: false,
				usage: emptyUsage(),
				responded: false,
				working: true,
				lastActivityAt: Date.now(),
				resolve,
				reject,
				cleanupAbort: () => run.signal?.removeEventListener("abort", onAbort),
				release: () => void this.#endRun(runId),
			};
			this.#active.set(runId, activeEntry);
			this.#ensureWatchdog();
			run.working?.(() => this.#active.get(runId)?.working ?? false);
			const started = this.#send({ type: "start_run", run: hosted.request });
			if (!started) {
				this.#active.delete(runId);
				void this.#endRun(runId);
				activeEntry.cleanupAbort();
				this.#stopWatchdogIfIdle();
				reject(new Error("Rust agent pool is not running."));
			}
		});
	}

	#hostedRunsOf(): HostedRuns {
		return (this.#hostedRuns ??= new HostedRuns(this.#hostPorts, this.#runHostParent));
	}

	/** Ends the host call context of a run and releases its run host. */
	async #endRun(runId: string): Promise<void> {
		this.#hostRuns.end(runId);
		await this.#hostedRuns?.close(runId);
	}

	/**
	 * Queues `content` for the next request of pooled run `runId`. A run that is unknown or has settled ignores it (the
	 * pool answers nothing); false when the pool is not running.
	 */
	steer(runId: string, content: string): boolean {
		return this.#send({ type: "steer", runId, content } satisfies PoolCommandFrame);
	}

	/** Queues `content` as a follow-up: another turn once pooled run `runId` would otherwise settle. */
	followUp(runId: string, content: string): boolean {
		return this.#send({ type: "follow_up", runId, content } satisfies PoolCommandFrame);
	}

	async close(): Promise<void> {
		const hosted = this.#hostedRuns;
		this.#hostedRuns = undefined;
		await hosted?.dispose();
		const napi = this.#napi;
		if (!napi) return;
		this.#napi = undefined;
		// The event loop sees `null` after shutdown and settles any still-active runs.
		napi.shutdown();
	}

	/** Starts the addon's pool on first use; throws `RustRuntimeMissingError` when the addon is not built. */
	#ensurePoolReady(): void {
		if (this.#napi) return;
		const addon = requireRustCoreNapi();
		const handle = new addon.NapiPoolHandle(this.#maxConcurrency, this.#shellConcurrency ?? null);
		this.#napi = handle;
		this.#attachNapiEvents(handle);
	}

	/** Receives addon events through its threadsafe callback (no polling); settles runs still active at shutdown. */
	#attachNapiEvents(handle: NapiPoolHandle): void {
		const closed = (failure?: Error): void => {
			if (this.#napi === handle) this.#napi = undefined;
			this.#rejectActiveRuns(failure ?? new Error("Rust agent pool shut down."));
		};
		handle.onEvent((line) => {
			if (line === null) {
				closed();
				return;
			}
			let frame: PoolEventFrame;
			try {
				frame = JSON.parse(line) as PoolEventFrame;
			} catch {
				return;
			}
			try {
				this.#handleFrame(frame);
			} catch (error) {
				closed(error instanceof Error ? error : new Error(errorMessage(error)));
			}
		});
	}

	#rejectActiveRuns(crashError: Error): void {
		for (const [runId, entry] of this.#active) {
			this.#active.delete(runId);
			void this.#endRun(runId);
			entry.cleanupAbort();
			entry.working = false;
			entry.run.workingChanged?.();
			entry.run.exited?.();
			entry.reject(crashError);
		}
		this.#stopWatchdogIfIdle();
	}

	#handleFrame(frame: PoolEventFrame): void {
		switch (frame.type) {
			case "pong":
				return;
			case "progress": {
				const entry = this.#active.get(frame.runId);
				if (entry) applyProgressFrame(entry, frame);
				return;
			}
			case "host_call":
			case "host_cancel":
				routeHostFrame(this.#hostPorts, frame, (reply) => this.#send(reply), this.#hostRuns);
				return;
			case "run_settled": {
				const entry = this.#active.get(frame.runId);
				if (!entry) return;
				this.#active.delete(frame.runId);
				this.#stopWatchdogIfIdle();
				// The host is released, and the transcript the runtime wrote is mirrored, before the run reports.
				void this.#endRun(frame.runId)
					.then(() => (frame.sessionFile ? mirrorTranscript(frame.sessionFile) : undefined))
					.finally(() => settleRunFrame(entry, frame));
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

	#send(payload: object): boolean {
		if (!this.#napi) return false;
		try {
			return this.#napi.sendCommand(JSON.stringify(payload));
		} catch {
			return false;
		}
	}
}
