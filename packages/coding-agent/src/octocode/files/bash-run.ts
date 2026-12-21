import type { ChildProcess } from "node:child_process";
import fs from "node:fs";
import { constants as osConstants } from "node:os";
import { sharedClock } from "@octocodeai/octocode-common/clock";
import { processLifetime } from "@octocodeai/octocode-common/process-lifetime";
import type { BashOperations } from "../../core/tools/index.ts";
import { clampTimeoutSeconds, resolveBashShell, spawnShell } from "../../utils/shell.ts";
import { RefusalWatch, sandboxDenials } from "../../utils/command-sandbox.ts";
import { groupAlive, groupMembers, KILL_GRACE_MS, killTree } from "../shared/process.ts";
import { shellGroupRegistration } from "../shared/shell-groups.ts";
import { recordForegroundGroup } from "./bash-groups.ts";
import { signalTree } from "../../utils/process-tree.ts";
import { firstLine } from "../shared/util.ts";
import type { BashJob } from "./bash-jobs/types.ts";
import { nonInteractiveEnv, type ShellSettings } from "./bash-jobs/shell.ts";

/**
 * How a foreground command runs: Octocode's local shell execution (core/tools/bash `createLocalShellOperations`, handed to
 * Octocode's bash as its `operations`), with two changes. Esc and the deadline stop the command's tree with SIGTERM and only
 * then SIGKILL (`killTree`), where Octocode sends SIGKILL at once and nothing gets to clean up (temp files, lock files, child
 * servers). And the caller learns the command's process group, so it can name processes the command left running
 * (`server &`). Such a group keeps running after the call returns and is stopped when this process exits; a server meant
 * to outlive the session is not started here.
 */

/** After the shell exits, how long its pipes may stay quiet before the output counts as complete (Octocode's own value). */
const EXIT_STDIO_GRACE_MS = 100;
/** Output of a running foreground command kept in memory, so a command moved to the background can start its log with it. */
const KEPT_OUTPUT_BYTES = 4 * 1024 * 1024;
/** Processes listed by name in the "left running" note; the rest are counted. */
const LISTED_STRAYS = 5;
/** After a stop, how long the waiter keeps reading: until SIGKILL has reached the group, and its last output has arrived. */
const STOP_DRAIN_MS = KILL_GRACE_MS + EXIT_STDIO_GRACE_MS;
/**
 * How long an aborted call waits for this tool: the command's SIGTERM cleanup and last output (`STOP_DRAIN_MS`), then
 * the time to close the spill file, so the result keeps what the command printed and says how it ended.
 */
export const BASH_ABORT_GRACE_MS = STOP_DRAIN_MS + 400;

/** Process groups of foreground commands running now: Octocode kills its own at exit, so these die with Octocode too. */
const running = new Set<number>();
/**
 * Groups whose command returned while processes it started (`server &`) still run in them. They get SIGTERM at exit, so a
 * server can clean up. A group id is not reused while a member lives; the ones that emptied are dropped before each new
 * command, which keeps the window in which a dead group's id could name someone else's group short.
 */
const strays = new Set<number>();
const killAtExit = (): void => {
	for (const pid of running) signalTree(pid, "SIGKILL");
	for (const pid of strays) if (groupAlive(pid)) signalTree(pid, "SIGTERM");
};

let unregister: (() => void) | undefined;
/** Keeps the exit release registered exactly while there is a group to stop. */
function syncExitHook(): void {
	const wanted = running.size + strays.size > 0;
	if (wanted === (unregister !== undefined)) return;
	if (wanted) unregister = processLifetime.acquire("foreground bash groups", { atExit: killAtExit });
	else {
		unregister?.();
		unregister = undefined;
	}
}

/** Removes each tracked group's owner record (`bash-groups.ts`) once the group is gone. */
const ownerRecords = new Map<number, () => void>();

function forget(pid: number): void {
	ownerRecords.get(pid)?.();
	ownerRecords.delete(pid);
}

function track(pid: number, command: string): void {
	for (const stray of strays)
		if (!groupAlive(stray)) {
			strays.delete(stray);
			forget(stray);
		}
	running.add(pid);
	syncExitHook();
	// An exit hook never runs after SIGKILL: a subagent's parent then stops the group (`shared/shell-groups.ts`), and the
	// next Octocode stops a top-level one's.
	ownerRecords.set(pid, recordForegroundGroup(pid, command));
}

/** The command returned: a group with members left keeps its exit hook as a stray, unless a background job owns it now. */
function untrack(pid: number, moved: boolean): void {
	running.delete(pid);
	if (!moved && process.platform !== "win32" && groupAlive(pid)) strays.add(pid);
	// A group a background job owns now has the job's record.
	else forget(pid);
	syncExitHook();
}

/** The last `KEPT_OUTPUT_BYTES` of what a command printed. */
class KeptOutput {
	private chunks: Buffer[] = [];
	private bytes = 0;
	private dropped = 0;

	push(chunk: Buffer): void {
		const kept = chunk.length > KEPT_OUTPUT_BYTES ? chunk.subarray(chunk.length - KEPT_OUTPUT_BYTES) : chunk;
		if (kept.length < chunk.length) {
			this.dropped += chunk.length - kept.length;
		}
		this.chunks.push(kept);
		this.bytes += kept.length;
		while (this.bytes > KEPT_OUTPUT_BYTES && this.chunks.length > 1) {
			const first = this.chunks.shift()!;
			this.bytes -= first.length;
			this.dropped += first.length;
		}
	}

	snapshot(): Buffer {
		const note = this.dropped > 0 ? [Buffer.from(`[${this.dropped} bytes of earlier output not kept]\n`)] : [];
		return Buffer.concat([...note, ...this.chunks]);
	}
}

/** Why a running foreground command moves: its deadline passed, or a message from the user is waiting for the agent. */
export type HandoffReason = "deadline" | "message";

/**
 * Hands a foreground command that is still running to the background job manager: what it printed so far, and when it
 * started. Returns the job, which now owns the process and its pipes.
 */
type Handoff = (child: ChildProcess, output: Buffer, startedAt: number, reason: HandoffReason) => BashJob;

/** Moves a command to the background once `pending()` says a message that asks for the agent (the user's) is waiting. */
export interface PendingWatch {
	pending: () => boolean;
	/** The command must have run this long first, so a quick one still returns its own result. */
	afterMs?: number;
	pollMs?: number;
}

const DEFAULT_WATCH_AFTER_MS = 1000;
const DEFAULT_WATCH_POLL_MS = 250;

/**
 * Resolves with the shell's exit code once it exited and its pipes ended, or fell quiet for `EXIT_STDIO_GRACE_MS`: a
 * process it left behind may hold them open forever. Output still arriving keeps it reading (Octocode's waitForChildProcess).
 * `detach` stops watching, leaves the process and its pipes alone, and resolves with undefined. `stopped` says the command
 * was told to stop: output then keeps it reading for `STOP_DRAIN_MS` after the shell exits and no longer, since a writer
 * that left the group is out of reach of the stop and would otherwise hold the call past its deadline.
 */
function waitForExit(child: ChildProcess): {
	done: Promise<number | null | undefined>;
	detach: () => void;
	stopped: () => void;
} {
	let detach = (): void => undefined;
	let stopped = (): void => undefined;
	const done = new Promise<number | null | undefined>((resolve, reject) => {
		let settled = false;
		let exited = false;
		let code: number | null = null;
		let idle: NodeJS.Timeout | undefined;
		let drain: NodeJS.Timeout | undefined;
		let stopRequested = false;
		const open = new Set(
			[child.stdout, child.stderr].filter(
				(pipe): pipe is NonNullable<typeof pipe> =>
					pipe !== null && !pipe.destroyed && !pipe.closed && !pipe.readableEnded,
			),
		);
		const unlisten: Array<() => void> = [];
		const listen = (target: NodeJS.EventEmitter, event: string, handler: Parameters<NodeJS.EventEmitter["on"]>[1]) => {
			target.on(event, handler);
			unlisten.push(() => target.off(event, handler));
		};
		const cleanup = () => {
			if (idle) clearTimeout(idle);
			if (drain) clearTimeout(drain);
			for (const off of unlisten.splice(0)) off();
		};
		detach = () => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(undefined);
		};
		const finalize = () => {
			if (settled) return;
			settled = true;
			cleanup();
			child.stdout?.destroy();
			child.stderr?.destroy();
			resolve(code);
		};
		const arm = () => {
			if (idle) clearTimeout(idle);
			idle = setTimeout(finalize, EXIT_STDIO_GRACE_MS);
		};
		const armDrain = () => {
			drain ??= setTimeout(finalize, STOP_DRAIN_MS);
		};
		stopped = () => {
			stopRequested = true;
			if (exited && !settled) armDrain();
		};
		for (const pipe of open) {
			const onPipeDone = () => {
				open.delete(pipe);
				if (exited && open.size === 0) finalize();
			};
			listen(pipe, "end", onPipeDone);
			listen(pipe, "close", onPipeDone);
			listen(pipe, "data", () => {
				if (exited && !settled) arm();
			});
		}
		listen(child, "error", (error) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(error);
		});
		const onChildExit = (exitCode: number | null) => {
			exited = true;
			code = exitCode;
			if (open.size === 0) finalize();
			else {
				arm();
				if (stopRequested) armDrain();
			}
		};
		listen(child, "exit", onChildExit);
		listen(child, "close", (exitCode) => {
			code ??= exitCode;
			finalize();
		});
		if (child.exitCode !== null || child.signalCode !== null) {
			queueMicrotask(() => onChildExit(child.exitCode));
		}
	});
	return { done, detach: () => detach(), stopped: () => stopped() };
}

/**
 * The foreground shell operations for one call. `onGroup` receives the command's process group leader when the
 * command returned on its own. At the deadline a command still running goes to `handoff` when there is one (it
 * keeps running; exec then throws the usual `timeout:` error, and the caller knows the job from its own handoff); with
 * none, `stopAtDeadline`, or when the handoff fails, or after an abort, the whole group is stopped. With `watch`, a
 * command that has run a moment also moves as soon as a user message is waiting, so the agent can answer it. A command
 * that cannot move (`sleep`) is stopped instead when `stopOnMessage` is called: waiting out a pure wait only delays the answer.
 */
export function foregroundOperations(
	settings: ShellSettings,
	onGroup: (pid: number) => void,
	handoff?: Handoff,
	onExit?: (signal: NodeJS.Signals | null) => void,
	{
		watch,
		stopAtDeadline = false,
		unsandboxed = false,
		stopOnMessage,
	}: { watch?: PendingWatch; stopAtDeadline?: boolean; unsandboxed?: boolean; stopOnMessage?: () => void } = {},
): BashOperations {
	return {
		exec: async (command, cwd, { onData, signal, timeout: requestedTimeout, env }) => {
			if (signal?.aborted) throw new Error("aborted");
			// Node timers stop at MAX_TIMER_SECONDS (clamped here): a longer timeout is that long, and a non-positive one is no timeout.
			const timeout = clampTimeoutSeconds(requestedTimeout);
			if (!fs.existsSync(cwd))
				throw new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`);
			const child = await spawnShell(resolveBashShell(settings), command, {
				cwd,
				registerGroup: shellGroupRegistration(),
				env: nonInteractiveEnv(env ?? process.env),
				unsandboxed,
			});
			const pid = child.pid;
			if (pid) track(pid, command);
			let moved = false;
			let timedOut = false;
			// Seconds the command ran when a waiting message moved it (a deadline reports its own length).
			let movedAfter: number | undefined;
			const startedAt = Date.now();
			const kept = handoff ? new KeptOutput() : undefined;
			const refusal = new RefusalWatch();
			const stop = () => {
				killTree(pid, KILL_GRACE_MS, child);
				waiter.stopped();
			};
			const read = (chunk: Buffer) => {
				kept?.push(chunk);
				refusal.push(chunk);
				onData(chunk);
			};
			const waiter = waitForExit(child);
			// Only a shell still running can move; one that exited is waiting for its pipes to end.
			const moveToBackground = (reason: HandoffReason): boolean => {
				if (!handoff || !kept || child.exitCode !== null || child.signalCode !== null) return false;
				child.stdout?.off("data", read);
				child.stderr?.off("data", read);
				try {
					handoff(child, kept.snapshot(), startedAt, reason);
				} catch {
					child.stdout?.on("data", read);
					child.stderr?.on("data", read);
					return false;
				}
				moved = true;
				waiter.detach();
				return true;
			};
			const timer =
				timeout === undefined
					? undefined
					: setTimeout(() => {
							timedOut = true;
							if (stopAtDeadline || !moveToBackground("deadline")) stop();
						}, timeout * 1000);
			const stopWatcher =
				watch && (handoff || stopOnMessage)
					? sharedClock.subscribe(
							() => {
								if (timedOut || Date.now() - startedAt < (watch.afterMs ?? DEFAULT_WATCH_AFTER_MS)) return;
								try {
									if (!watch.pending()) return;
								} catch {
									return;
								}
								timedOut = true;
								movedAfter = Math.round((Date.now() - startedAt) / 1000);
								if (!handoff) {
									stopOnMessage?.();
									stop();
									stopWatcher?.();
								} else if (moveToBackground("message")) stopWatcher?.();
								else timedOut = false;
							},
							{ everyMs: watch.pollMs ?? DEFAULT_WATCH_POLL_MS },
						)
					: undefined;
			child.stdout?.on("data", read);
			child.stderr?.on("data", read);
			// An abort during `prepareTree` fired before this listener existed: stop the command now, not when it ends.
			if (signal?.aborted) stop();
			else signal?.addEventListener("abort", stop, { once: true });
			try {
				const code = await waiter.done;
				if (signal?.aborted) throw new Error("aborted");
				if (timedOut) throw new Error(`timeout:${movedAfter ?? timeout}`);
				// A failed command says what the sandbox refused it, so the cause is a path or host, not a bare EPERM.
				const refused = code === 0 ? undefined : await sandboxDenials(child, { suspected: refusal.seen });
				if (refused) onData(Buffer.from(`\n${refused}\n`));
				onExit?.(child.signalCode);
				if (pid) onGroup(pid);
				// A signal-killed shell has no exit code: the shell convention keeps it from reading as success.
				return { exitCode: code ?? (child.signalCode ? 128 + (osConstants.signals[child.signalCode] ?? 0) : 1) };
			} finally {
				if (!moved) {
					child.stdout?.off("data", read);
					child.stderr?.off("data", read);
				}
				if (pid) untrack(pid, moved);
				if (timer) clearTimeout(timer);
				stopWatcher?.();
				signal?.removeEventListener("abort", stop);
			}
		},
	};
}

/**
 * The per-call fact for a command that returned while processes it started (`server &`) still run in its group:
 * which ones, and how to stop them. Undefined when the group is gone (always on Windows, which has no groups).
 */
export async function strayNote(pid: number): Promise<string | undefined> {
	if (process.platform === "win32" || !groupAlive(pid)) return undefined;
	const members = await groupMembers(pid);
	if (members.length === 0) return undefined;
	const listed = members
		.slice(0, LISTED_STRAYS)
		.map((member) => `${member.pid} ${firstLine(member.command).slice(0, 80)}`);
	const more = members.length > LISTED_STRAYS ? `; +${members.length - LISTED_STRAYS} more` : "";
	return `Still running after the command returned (stopped when this session ends): ${listed.join("; ")}${more}. Stop: kill -- -${pid}. Use background: true to have such a process's exit reported.`;
}
