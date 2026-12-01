import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import readline from "node:readline";
import { adoptTree } from "../../../utils/process-tree.ts";
import { leadsProcessGroup, trackDetachedChildPid, untrackDetachedChildPid } from "../../../utils/shell.ts";
import { SUBAGENT_STOP_GRACE_MS, WATCHDOG } from "../process/outcome.ts";
import type { ChildRun } from "../process/run-phase.ts";
import type { ChildGateBridge } from "./gate-bridge.ts";
import type { PoolEventFrame } from "./rust-pool-types.ts";

/** How long `octocode-core pool` gets to emit its `ready` frame before startup fails. */
const POOL_READY_TIMEOUT_MS = 15_000;

export interface SpawnedPoolSubprocess {
	readonly proc: ChildProcessWithoutNullStreams;
	readonly ready: Promise<number>;
}

/** Spawns `octocode-core pool` over JSONL stdio, adopting its process tree and wiring frame & close handlers. */
export function spawnPoolSubprocess(options: {
	bin: string;
	maxConcurrency: number;
	shellConcurrency?: number;
	env: NodeJS.ProcessEnv;
	onFrame: (frame: PoolEventFrame) => void;
	onClose: (proc: ChildProcessWithoutNullStreams, code: number | null) => void;
	onStartupFailed: (proc: ChildProcessWithoutNullStreams) => void;
}): SpawnedPoolSubprocess {
	const args = ["pool", "--max-concurrency", String(options.maxConcurrency)];
	if (options.shellConcurrency !== undefined) {
		args.push("--shell-concurrency", String(options.shellConcurrency));
	}
	const proc = spawn(options.bin, args, {
		stdio: ["pipe", "pipe", "pipe"],
		env: options.env,
		detached: leadsProcessGroup(),
	});
	const trackedPid = proc.pid;
	adoptTree(trackedPid);
	if (trackedPid) trackDetachedChildPid(trackedPid, { graceful: true });
	// Drain stderr so the 64 KiB pipe buffer cannot fill and deadlock the pool process.
	proc.stderr.resume();
	// A write to a pool that already exited fails with EPIPE; its close handler settles active runs.
	proc.stdin.on("error", () => undefined);

	const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
	rl.on("line", (line) => {
		const trimmed = line.trim();
		if (!trimmed) return;
		let frame: PoolEventFrame;
		try {
			frame = JSON.parse(trimmed) as PoolEventFrame;
		} catch {
			return;
		}
		options.onFrame(frame);
	});

	const ready = new Promise<number>((resolve, reject) => {
		let settled = false;
		const cleanupReady = () => {
			clearTimeout(readyTimer);
			proc.removeListener("close", onEarlyClose);
			proc.removeListener("error", onEarlyError);
			rl.removeListener("line", checkReady);
		};
		const failReady = (error: Error) => {
			if (settled) return;
			settled = true;
			cleanupReady();
			options.onStartupFailed(proc);
			reject(error);
		};
		const onEarlyClose = (code: number | null) => {
			failReady(new Error(`octocode-core pool exited before ready (code=${code ?? "null"})`));
		};
		const onEarlyError = (error: Error) => {
			failReady(new Error(`octocode-core pool failed to start: ${error.message}`));
		};
		const readyTimer = setTimeout(() => {
			try {
				proc.kill("SIGKILL");
			} catch {
				// Already exited
			}
			failReady(new Error(`octocode-core pool did not become ready within ${POOL_READY_TIMEOUT_MS} ms`));
		}, POOL_READY_TIMEOUT_MS);
		readyTimer.unref();
		proc.once("close", onEarlyClose);
		proc.once("error", onEarlyError);
		const checkReady = (frameLine: string) => {
			try {
				const parsed = JSON.parse(frameLine.trim()) as PoolEventFrame;
				if (parsed.type === "ready" && !settled) {
					settled = true;
					cleanupReady();
					resolve(parsed.pid);
				}
			} catch {
				// Handled by main listener
			}
		};
		rl.on("line", checkReady);
	});

	proc.once("close", (code) => {
		if (trackedPid) untrackDetachedChildPid(trackedPid);
		options.onClose(proc, code);
	});

	return { proc, ready };
}

/** Sends `shutdown` over stdin and waits up to 1s for `proc` to exit before `SIGKILL`. */
export async function closePoolSubprocess(proc: ChildProcessWithoutNullStreams): Promise<void> {
	try {
		proc.stdin.write(`${JSON.stringify({ type: "shutdown" })}\n`);
		proc.stdin.end();
	} catch {
		// Ignore broken pipe on close
	}
	await new Promise<void>((resolve) => {
		const timer = setTimeout(() => {
			proc.kill("SIGKILL");
			resolve();
		}, 1_000);
		timer.unref();
		proc.once("close", () => {
			clearTimeout(timer);
			resolve();
		});
	});
}

export interface WatchdogPoolEntry {
	readonly run: ChildRun;
	readonly bridge: ChildGateBridge;
	working: boolean;
	lastActivityAt: number;
	stalling?: boolean;
	reject: (error: Error) => void;
	cleanupAbort: () => void;
}

/** Cancels and force-settles pooled runs that exceed their idle timeout. */
export function tickPoolWatchdog<E extends WatchdogPoolEntry>(
	active: Map<string, E>,
	now: number,
	send: (payload: Record<string, unknown>) => boolean,
	onSettled: () => void,
): void {
	for (const [runId, entry] of active) {
		if (entry.stalling) continue;
		const idleLimit = entry.run.limits?.idleMs ?? WATCHDOG.idleMs;
		if (now - entry.lastActivityAt < idleLimit) continue;
		entry.stalling = true;
		entry.working = false;
		entry.run.workingChanged?.();
		send({ type: "cancel_run", runId, userStop: false });
		const forceTimer = setTimeout(() => {
			const current = active.get(runId);
			if (!current) return;
			active.delete(runId);
			current.cleanupAbort();
			current.run.exited?.();
			current.bridge.close();
			current.reject(new Error(`Subagent stopped: no output for ${Math.round(idleLimit / 1000)}s in rust-pool.`));
			onSettled();
		}, SUBAGENT_STOP_GRACE_MS);
		forceTimer.unref();
	}
}
