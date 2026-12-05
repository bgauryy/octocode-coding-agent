/**
 * Shared command execution utilities for features and custom tools.
 */

import { spawn } from "node:child_process";
import os from "node:os";
import { StringDecoder } from "node:string_decoder";
import { waitForChildProcess } from "@octocodeai/octocode-common/child-process";
import { leadsProcessGroup, trackDetachedChildPid, untrackDetachedChildPid } from "../utils/shell.ts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";

/**
 * Options for executing shell commands.
 */
export interface ExecOptions {
	/** AbortSignal to cancel the command */
	signal?: AbortSignal;
	/** Timeout in milliseconds */
	timeout?: number;
	/** Working directory */
	cwd?: string;
	/** Most bytes kept per stream (default 10 MiB): stdout keeps its first bytes, stderr its last. */
	maxBytes?: number;
}

/**
 * Result of executing a shell command.
 */
export interface ExecResult {
	stdout: string;
	stderr: string;
	code: number;
	killed: boolean;
	/** True when a stream exceeded `maxBytes` and part of its output was dropped. */
	truncated: boolean;
}

/** Default per-stream output cap. */
const DEFAULT_EXEC_MAX_BYTES = 10 * 1024 * 1024;

/** Keeps the first `max` bytes of a stream as text; a character the cap would split is dropped whole. */
function headCapture(max: number) {
	const decoder = new StringDecoder("utf8");
	let text = "";
	let bytes = 0;
	let truncated = false;
	return {
		push(chunk: Buffer) {
			const room = max - bytes;
			if (chunk.length > room) truncated = true;
			if (room <= 0) return;
			const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
			bytes += part.length;
			text += decoder.write(part);
		},
		result: () => ({ text, truncated }),
	};
}

/** Keeps the last `max` bytes of a stream as text; a character cut at the start is dropped whole. */
function tailCapture(max: number) {
	const chunks: Buffer[] = [];
	let bytes = 0;
	let truncated = false;
	return {
		push(chunk: Buffer) {
			chunks.push(chunk);
			bytes += chunk.length;
			while (chunks.length > 1 && bytes - chunks[0].length >= max) bytes -= chunks.shift()!.length;
			if (bytes > max) truncated = true;
		},
		result: () => {
			let all = Buffer.concat(chunks);
			if (all.length > max) all = all.subarray(all.length - max);
			let start = 0;
			// Skip continuation bytes of a character the cut began inside.
			if (truncated) while (start < all.length && (all[start] & 0xc0) === 0x80) start++;
			return { text: new StringDecoder("utf8").write(all.subarray(start)), truncated };
		},
	};
}

/** How long a process told to stop gets before it is forced. */
const FORCE_KILL_MS = 5000;

/** A process a signal ended has no exit code: the shell's `128 + n`, so it never reads as success. */
function signalExitCode(signal: NodeJS.Signals | null): number {
	const number = signal ? os.constants.signals[signal] : undefined;
	return number === undefined ? 1 : 128 + number;
}

/**
 * Execute a shell command and return stdout/stderr/code.
 * Supports timeout and abort signal.
 *
 * On POSIX the command leads a session of its own (`detached`, so `setsid`): it is not in the terminal's foreground
 * group, has no controlling terminal to open as `/dev/tty`, and Ctrl+Z or a terminal signal does not reach it. A stop
 * signals its whole group, so a tree it started ends with it; Octocode exiting kills a group still running.
 */
export async function execCommand(
	command: string,
	args: string[],
	cwd: string,
	options?: ExecOptions,
): Promise<ExecResult> {
	return new Promise((resolve) => {
		const group = leadsProcessGroup();
		const proc = spawn(command, args, {
			cwd,
			shell: false,
			detached: group,
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});
		const pid = proc.pid;
		if (group && pid) trackDetachedChildPid(pid);

		const maxBytes = options?.maxBytes ?? DEFAULT_EXEC_MAX_BYTES;
		const out = headCapture(maxBytes);
		const err = tailCapture(maxBytes);
		const collected = () => {
			const o = out.result();
			const e = err.result();
			return { stdout: o.text, stderr: e.text, truncated: o.truncated || e.truncated };
		};
		let killed = false;
		let timeoutId: NodeJS.Timeout | undefined;
		// `proc.killed` only says a signal was sent, so the escalation asks whether the process really ended.
		let exited = false;
		let forceKill: NodeJS.Timeout | undefined;
		proc.once("exit", () => {
			exited = true;
			// A process group can outlive its root; keep its escalation and exit tracking.
			if (!group) clearTimeout(forceKill);
		});
		/** The command's group (its descendants too); only the command itself once its group is gone or on Windows. */
		const signal = (name: NodeJS.Signals) => {
			if (group && pid) {
				try {
					process.kill(-pid, name);
					return;
				} catch {
					// The group is gone: only a root that has not exited is left to signal.
				}
			}
			if (!exited) proc.kill(name);
		};
		// Stops the wait once the command was told to stop: a writer that left its group outlives the kill.
		const stopped = new AbortController();

		const killProcess = () => {
			if (!killed) {
				killed = true;
				stopped.abort();
				signal("SIGTERM");
				// Force kill after 5 seconds if SIGTERM doesn't work
				if (exited && !group) return;
				forceKill = setTimeout(() => {
					if (group || !exited) signal("SIGKILL");
					forceKill = undefined;
					if (group && pid) untrackDetachedChildPid(pid);
				}, FORCE_KILL_MS);
				forceKill.unref();
			}
		};

		// Handle abort signal
		if (options?.signal) {
			if (options.signal.aborted) {
				killProcess();
			} else {
				options.signal.addEventListener("abort", killProcess, { once: true });
			}
		}

		if (options?.timeout && options.timeout > 0) {
			timeoutId = setTimeout(() => {
				killProcess();
			}, options.timeout);
		}

		proc.stdout?.on("data", (data) => {
			out.push(data);
		});

		proc.stderr?.on("data", (data) => {
			err.push(data);
		});

		// Wait for process termination without hanging on inherited stdio handles
		// held open by detached descendants.
		const settled = () => {
			if (group && pid && !forceKill) untrackDetachedChildPid(pid);
		};
		waitForChildProcess(proc, stopped.signal)
			.finally(settled)
			.then((code) => {
				if (timeoutId) clearTimeout(timeoutId);
				if (options?.signal) {
					options.signal.removeEventListener("abort", killProcess);
				}
				resolve({ ...collected(), code: code ?? signalExitCode(proc.signalCode), killed });
			})
			.catch((error: unknown) => {
				if (timeoutId) clearTimeout(timeoutId);
				if (options?.signal) {
					options.signal.removeEventListener("abort", killProcess);
				}
				// The process never ran or could not be waited for: why is the only output there is.
				const why = errorMessage(error);
				const got = collected();
				resolve({ ...got, stderr: got.stderr ? `${got.stderr}\n${why}` : why, code: 1, killed });
			});
	});
}
