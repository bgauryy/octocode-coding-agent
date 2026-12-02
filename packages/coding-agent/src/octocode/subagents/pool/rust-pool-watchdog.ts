import { SUBAGENT_STOP_GRACE_MS, WATCHDOG } from "../process/outcome.ts";
import type { ChildRun } from "../process/run-phase.ts";

export interface WatchdogPoolEntry {
	readonly run: ChildRun;
	working: boolean;
	lastActivityAt: number;
	stalling?: boolean;
	reject: (error: Error) => void;
	cleanupAbort: () => void;
	/** Releases what the run holds (its run host). */
	release: () => void;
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
			current.release();
			current.reject(new Error(`Subagent stopped: no output for ${Math.round(idleLimit / 1000)}s in rust-pool.`));
			onSettled();
		}, SUBAGENT_STOP_GRACE_MS);
		forceTimer.unref();
	}
}
