import { processLifetime } from "@octocodeai/octocode-common/process-lifetime";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { reapWithParent, signalTree } from "./process-tree.ts";

/**
 * Detached child processes (bash trees, subagents) must be tracked so they can be killed on parent shutdown signals
 * (SIGHUP/SIGTERM), an emergency or uncaught-exception exit, and any `process.exit` that comes before they stopped:
 * their process groups survive the death of this process. A normal stop untracks them first. A `graceful` child (a
 * subagent) is stopped by the graceful shutdown itself, so it can report and save its work: a signal handler spares it
 * (`sparingGraceful`), and only an exit, crash or emergency exit kills it. Ctrl+Z does not stop them: each runs in a
 * session of its own without a controlling terminal, outside the foreground group the suspend stops (`lifecycle.ts`).
 */
const trackedDetachedChildPids = new Set<number>();
const gracefulDetachedChildPids = new Set<number>();
/** What the owner of a child also stops once the child is killed: processes the child started outside its group. */
const afterKills = new Map<number, () => void>();
let registered = false;

/**
 * `afterKill` runs synchronously right after the last-resort kill (never after a normal stop): a subagent's bash commands
 * lead groups of their own, which its killed process can no longer stop and whose asynchronous cleanup an exiting
 * process never reaches.
 */
export function trackDetachedChildPid(pid: number, options?: { graceful?: boolean; afterKill?: () => void }): void {
	trackedDetachedChildPids.add(pid);
	// A host killed without cleanup runs no exit hook: its one watcher ends the group once the host is gone.
	reapWithParent(pid);
	if (options?.graceful) gracefulDetachedChildPids.add(pid);
	if (options?.afterKill) afterKills.set(pid, options.afterKill);
	if (!registered) {
		registered = true;
		// Synchronous, so it runs on every `process.exit`, where a pending SIGKILL timer would be lost.
		processLifetime.acquire("detached children", { atExit: () => killTrackedDetachedChildren() });
	}
}

export function untrackDetachedChildPid(pid: number): void {
	trackedDetachedChildPids.delete(pid);
	gracefulDetachedChildPids.delete(pid);
	afterKills.delete(pid);
}

export function killTrackedDetachedChildren(options?: { sparingGraceful?: boolean }): void {
	for (const pid of trackedDetachedChildPids) {
		if (options?.sparingGraceful && gracefulDetachedChildPids.has(pid)) continue;
		if (process.platform === "win32") signalTree(pid, "SIGKILL");
		else {
			try {
				// Every tracked POSIX child leads a group. Its root PID may be reused after it exits.
				process.kill(-pid, "SIGKILL");
			} catch {
				// The group is gone; never fall back to a possibly unrelated positive PID.
			}
		}
		const afterKill = afterKills.get(pid);
		untrackDetachedChildPid(pid);
		try {
			afterKill?.();
		} catch (error) {
			// The exit still kills the remaining children; the failure is shown, not swallowed.
			process.stderr.write(`Octocode could not stop what child ${pid} left running: ${errorMessage(error)}\n`);
		}
	}
}
