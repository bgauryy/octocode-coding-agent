import { type ChildProcess, spawn } from "node:child_process";
import { sharedClock } from "@octocodeai/octocode-common/clock";
import { validPid } from "./process-id.ts";
import { windowsTree } from "./windows/winhelper.ts";
import { system32Executable } from "./windows/winpath.ts";

/**
 * Process-tree control shared by every shell executor (core's local bash, Octocode's foreground and background bash,
 * subagents, hooks, RPC): spawn the root with `detached: process.platform !== "win32"` (see `spawnShell` in
 * shell.ts), call `prepareTree` before and `adoptTree` after it, and end it with `signalTree`.
 */

/** `taskkill /T /F` on `pid`: walks the tree below a live root, and fails (exit 128) once the root has exited. Never throws. */
export function taskkillTree(pid: number): void {
	try {
		spawn(system32Executable("taskkill.exe"), ["/pid", String(pid), "/T", "/F"], {
			stdio: "ignore",
			windowsHide: true,
		}).on("error", () => undefined);
	} catch {
		// taskkill is missing; nothing more to do.
	}
}

/**
 * Ends the Windows tree rooted at `pid`: its job when the helper holds one (every member goes, also the descendants of
 * a root that exited), else, or when the job could not be killed, `taskkill`. Resolves once the job is ended.
 */
export async function killWindowsTree(pid: number): Promise<void> {
	if (windowsTree.owns(pid) && (await windowsTree.kill(pid))) return;
	taskkillTree(pid);
}

/**
 * Starts what tracking a process tree needs, before the process spawns: on Windows, the helper that owns its job (its
 * startup takes a while, and a child started before the assignment is not in the job). A no-op elsewhere.
 */
export async function prepareTree(): Promise<void> {
	if (process.platform === "win32") await windowsTree.start();
}

/**
 * Right after spawning the root of a tree: on Windows, puts it in a job, so `signalTree`, `stopTree` and `killTree`
 * reach assigned members and the job ends with Octocode. Assignment is asynchronous and best effort. A no-op elsewhere:
 * POSIX callers own a process group (`detached: true`), which does not retain descendants that leave that group.
 */
export function adoptTree(pid: number | undefined): void {
	if (process.platform === "win32") void windowsTree.assign(pid);
}

// The one watcher of this process: it reads `+<pgid>` and `-<pgid>` lines from its stdin, a pipe only this process holds,
// and runs nothing while it waits. End of input means this process is gone (or let go of the last group): every group
// still listed that has a member gets SIGTERM, then SIGKILL one second later. Only shell builtins run before that.
const PARENT_WATCH = [
	'groups=" "',
	"while IFS= read -r line; do",
	'  g=${line#?}; case "$g" in "" | *[!0-9]*) continue ;; esac',
	'  case "$line" in',
	'    +*) groups="$groups$g " ;;',
	'    -*) case "$groups" in *" $g "*) groups="${groups%% $g *} ${groups#* $g }" ;; esac ;;',
	"  esac",
	"done",
	'alive=""',
	'for g in $groups; do kill -0 -- "-$g" 2>/dev/null && alive="$alive $g"; done',
	'[ -n "$alive" ] || exit 0',
	'for g in $alive; do kill -s TERM -- "-$g" 2>/dev/null; done',
	"sleep 1",
	'for g in $alive; do kill -s KILL -- "-$g" 2>/dev/null; done',
].join("\n");

/** How often this process looks (one `kill(-pgid, 0)` each, no process started) for watched groups that emptied. */
const PRUNE_MS = 1_000;

/** The process groups the watcher ends with this process, and what it runs on. */
const watched = new Set<number>();
let watcher: ChildProcess | undefined;
/** `/bin/sh` could not be started: nothing is watched in this process. */
let unavailable = false;
let stopPrune: (() => void) | undefined;

/** Whether process group `pgid` has a member: `kill(-pgid, 0)`, which also answers for a group whose leader exited. */
function groupLive(pgid: number): boolean {
	try {
		process.kill(-pgid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** Tells the watcher one change; a watcher that is gone is replaced at the next prune. */
function tell(line: string): void {
	watcher?.stdin?.write(`${line}\n`);
}

/** Starts the watcher and hands it every group watched now. Its handles never keep this process alive. */
function startWatcher(): ChildProcess | undefined {
	if (unavailable) return undefined;
	let child: ChildProcess;
	try {
		// Its own session, so a signal to this process's group (Ctrl-C, a closed terminal) does not reach it.
		child = spawn("/bin/sh", ["-c", PARENT_WATCH], {
			stdio: ["pipe", "ignore", "ignore"],
			detached: true,
			env: { PATH: "/bin:/usr/bin" },
		});
	} catch {
		unavailable = true;
		return undefined;
	}
	const forget = () => {
		if (watcher === child) watcher = undefined;
	};
	child.on("error", () => {
		unavailable = child.pid === undefined;
		forget();
	});
	child.on("exit", forget);
	child.stdin?.on("error", forget);
	child.unref();
	(child.stdin as (NodeJS.WritableStream & { unref?: () => void }) | null)?.unref?.();
	if (child.pid === undefined) return undefined;
	watcher = child;
	for (const pgid of watched) tell(`+${pgid}`);
	return child;
}

/** Drops the groups that emptied; once none is left the watcher's input ends and it exits. Replaces a watcher that died. */
function prune(): void {
	if (unavailable) watched.clear();
	for (const pgid of watched) {
		if (groupLive(pgid)) continue;
		watched.delete(pgid);
		tell(`-${pgid}`);
	}
	if (watched.size > 0) {
		if (!watcher) startWatcher();
		return;
	}
	stopPrune?.();
	stopPrune = undefined;
	watcher?.stdin?.end();
	watcher = undefined;
}

/**
 * For a root that leads its own process group (spawned `detached`) and whose group must not outlive this process even
 * when this process is killed without cleanup: hands the group to this process's one watcher, a detached `sh` that ends
 * every group it holds once this process is gone, also when a root exited and only background children remain. The
 * watcher learns of the death from the end of its input (a pipe only this process holds open), so it polls nothing; it
 * does not end a group while this process lives. This process drops a group within a second of its last member, and the
 * watcher exits once it holds none. The roots keep their own pipes. Returns the watcher's pid (undefined on Windows,
 * where the job ends with Octocode, or when it could not start).
 */
export function reapWithParent(pid: number | undefined): number | undefined {
	if (process.platform === "win32" || !validPid(pid)) return undefined;
	const added = !watched.has(pid);
	watched.add(pid);
	// A running watcher is told of the new group; a new one is handed every group, this one included.
	if (watcher && added) tell(`+${pid}`);
	const running = watcher ?? startWatcher();
	if (!running) {
		watched.delete(pid);
		return undefined;
	}
	stopPrune ??= sharedClock.subscribe(prune, { everyMs: PRUNE_MS });
	return running.pid;
}

/**
 * Sends `signal` to the process tree rooted at `pid`: its process group on POSIX (spawn it with `detached: true` so it
 * leads one; otherwise only the process itself is signalled), and on Windows, which has no signals, its job (see
 * `adoptTree`) or else `taskkill /T /F`. Never throws.
 */
export function signalTree(pid: number | undefined, signal: NodeJS.Signals): void {
	if (!validPid(pid)) return;
	if (process.platform === "win32") {
		void killWindowsTree(pid);
		return;
	}
	try {
		process.kill(-pid, signal);
	} catch {
		try {
			process.kill(pid, signal);
		} catch {
			// Already gone.
		}
	}
}
