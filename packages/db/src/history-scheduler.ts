import { DAY_MS, HOUR_MS } from "../../common/src/time.ts";
import type { AgentDb } from "./db.ts";
import { DEFAULT_HISTORY_WINDOWS, type HistoryWindows } from "./history-archive.ts";
import { sharedDbWriter } from "./writer/shared.ts";

/** Next housekeeping time and at most one admitted pass per database in this process. */
const due = new Map<string, number>();
let nextSweep = 0;
/** A waiter can detach on timeout even when an admitted pass remains blocked. */
const running = new Map<string, Set<() => void>>();

/**
 * Schedules at most one daily history pass on the database's bounded writer. Compression, archive reads and SQLite
 * run there; unavailable workers never fall back to the calling thread. Busy, locked or failed passes retry in an
 * hour. The global windows are read when the pass is admitted; errors never reach the foreground caller.
 */
export function scheduleHistoryArchive(
	agentDb: () => AgentDb,
	windows: HistoryWindows | (() => HistoryWindows) = DEFAULT_HISTORY_WINDOWS,
	now: () => number = Date.now,
): void {
	let target: AgentDb;
	try {
		target = agentDb();
	} catch {
		return;
	}
	const file = target.file;
	const at = now();
	// A long-lived host may visit thousands of workspaces it never reopens.
	if (at >= nextSweep) {
		nextSweep = at + HOUR_MS;
		for (const [path, deadline] of due) if (deadline <= at) due.delete(path);
	}
	if (running.has(file) || (due.get(file) ?? 0) > at) return;
	due.set(file, at + DAY_MS);
	const waiters = new Set<() => void>();
	running.set(file, waiters);
	const run = async () => {
		try {
			if (!target.db.isOpen) {
				due.delete(file);
				return;
			}
			const writer = sharedDbWriter({
				file,
				mirrorFile: target.mirrorFile,
				archiveDir: target.archiveDir,
				privateParent: false,
				workspace: target.workspace,
				historySource: target.historySource,
				workspaceDir: target.workspaceDir,
			});
			if ((await writer.archive(now(), typeof windows === "function" ? windows() : windows)).skipped)
				due.set(file, now() + HOUR_MS);
		} catch {
			// A failed archive leaves its source rows in place; a committed archive can safely be retried.
			due.set(file, now() + HOUR_MS);
		} finally {
			running.delete(file);
			for (const done of waiters) done();
			waiters.clear();
		}
	};
	setImmediate(() => void run()).unref();
}

/**
 * Wait until every admitted history pass has settled, at most `timeoutMs`; false when one is still running. A session
 * being disposed awaits this, so its pass does not write to the database after the session is gone. A pass still
 * running at the bound goes on in the writer; an interrupted one leaves its rows in place for a later pass.
 */
export async function historyArchivesSettled(timeoutMs: number): Promise<boolean> {
	const admitted = [...running.values()];
	if (!admitted.length) return true;
	return new Promise<boolean>((resolve) => {
		let pending = admitted.length;
		const done = () => {
			if (--pending === 0) {
				clearTimeout(timer);
				resolve(true);
			}
		};
		// Keep the process alive for the caller's bound, even though the worker is unref'd.
		const timer = setTimeout(() => {
			for (const waiters of admitted) waiters.delete(done);
			resolve(false);
		}, timeoutMs);
		for (const waiters of admitted) waiters.add(done);
	});
}
