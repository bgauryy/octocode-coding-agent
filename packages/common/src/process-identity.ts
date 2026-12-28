import { keepOwnStart, keptOwnStart } from "./own-start.ts";
import { PS_UTC_ENV, psFieldsSync, utcSeconds } from "./process-start.ts";

/**
 * Whether a pid names a live process, and whether it is the one that recorded a start time. Each start-time read is one
 * `ps` on the calling thread, never cached: for a one-off question. The coding agent's `shared/process.ts` adds the
 * shared, cached judgement its timers and sweeps use.
 */

/** Whether a process with this pid exists (EPERM: it exists but belongs to someone else). Non-positive or non-integer pids are not alive. */
export function processAlive(pid: unknown): boolean {
	if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** `ps -o lstart=` of one process on the calling thread (undefined: no `ps`, a timeout, or no such process). */
function psStart(pid: number, env: NodeJS.ProcessEnv): string | undefined {
	return psFieldsSync(pid, "lstart=", env)?.trim().replace(/\s+/g, " ") || undefined;
}

/** A pid `ps` can be asked about: POSIX, a positive integer. */
export const askablePid = (pid: number): boolean => process.platform !== "win32" && Number.isInteger(pid) && pid > 0;

/**
 * When the process with this pid started, as whole seconds since the epoch in a decimal string (time-zone free, so
 * two Octocode processes in different zones agree), or undefined when unknown (Windows, no `ps`, no such process). A
 * pid alone proves nothing once the system reuses it; the pid plus this value names one process. One `ps` on the
 * calling thread: for this process (read once and kept) or a one-off; timers and exit paths use an asynchronous read.
 */
export function processStartTime(pid: number): string | undefined {
	if (!askablePid(pid)) return undefined;
	const kept = pid === process.pid ? keptOwnStart() : undefined;
	if (kept) return kept.started;
	const lstart = psStart(pid, PS_UTC_ENV());
	const started = lstart === undefined ? undefined : utcSeconds(lstart);
	if (pid === process.pid) keepOwnStart(started);
	return started;
}

/**
 * The start time of a live `pid` compared with a recorded `started`: `unknown` when it cannot be read. A value recorded
 * before start times were time-zone free (`Mon Jan  2 15:04:05 2006`) is compared in this zone.
 */
export function compareProcessStart(pid: number, started: string): "same" | "other" | "unknown" {
	const now = /^\d+$/.test(started) ? processStartTime(pid) : psStart(pid, { ...process.env, LC_ALL: "C" });
	return now === undefined ? "unknown" : now === started ? "same" : "other";
}

/**
 * Whether `pid` may still be the process that recorded `started`: alive, and not a later process that got the pid.
 * Lenient: without a recorded or readable start time it is just {@link processAlive}.
 */
export function mayStillRun(pid: unknown, started: string | null | undefined): boolean {
	return processAlive(pid) && (!started || compareProcessStart(pid as number, started) !== "other");
}
