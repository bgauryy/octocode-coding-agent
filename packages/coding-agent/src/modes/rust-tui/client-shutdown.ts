import { spawnSync } from "node:child_process";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import type { AgentSessionRuntime } from "../../core/agent-session-runtime.ts";
import { drainDbWriters } from "../../storage/database.ts";
import { armShutdownDeadline } from "../rpc/shutdown-deadline.ts";
import type { Bridge } from "./bridge.ts";
import type { TerminalClient } from "./transport.ts";

/**
 * What a client that died by a signal leaves on: its modes (keyboard flags, mouse and focus reports, bracketed paste,
 * alternate scroll), a hidden cursor and the alternate screen. Its own exit path writes these; after a signal death
 * nothing did, so the next UI or the shell would start on them.
 */
const CLIENT_MODES_OFF =
	"\x1b[<u\x1b[?1007l\x1b[?1006l\x1b[?1004l\x1b[?1003l\x1b[?1002l\x1b[?1000l\x1b[?2004l\x1b[0m\x1b[?7h\x1b[?25h\x1b[?1049l";

/** `exited`, or `"running"` when the client is still running after `ms`. */
export async function exitWithin(exited: Promise<number | null>, ms: number): Promise<number | null | "running"> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			exited,
			new Promise<"running">((resolve) => {
				timer = setTimeout(() => resolve("running"), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** Waits for a client that was told to stop; one still running after `ms` is killed. */
export async function stopClient(client: TerminalClient, exited: Promise<number | null>, ms: number) {
	const code = await exitWithin(exited, ms);
	if (code !== "running") return code;
	client.kill("SIGKILL");
	return exited;
}

/** A client that died by a signal restored nothing: leave its modes so the next UI or the shell starts clean. */
export function restoreTerminalAfter(code: number | null): void {
	if (code !== null) return;
	if (process.stdout.isTTY) process.stdout.write(CLIENT_MODES_OFF);
	// The line discipline too: it was left raw, and a later raw-mode switch would take raw as the mode to restore.
	if (process.stdin.isTTY) spawnSync("stty", ["sane"], { stdio: ["inherit", "ignore", "ignore"] });
}

interface SignalShutdown {
	runtime: AgentSessionRuntime;
	client: TerminalClient;
	exited: Promise<number | null>;
	/** Absent when the signal came before the handshake: nothing was bound. */
	bridge: Bridge | undefined;
	signal: NodeJS.Signals;
	code: number;
	graceMs: number;
	exit: (code: number) => void;
}

/**
 * A termination signal (`rpc-mode.ts`): stop the client and wait for it to restore the terminal, cancel the dialogs,
 * dispose, drain, exit with the signal's code. A hung dispose cannot outlive the deadline.
 */
export async function shutdownOnSignal({
	runtime,
	client,
	exited,
	bridge,
	signal,
	code,
	graceMs,
	exit,
}: SignalShutdown) {
	armShutdownDeadline(code, undefined, exit as (code?: number) => never);
	client.kill("SIGTERM");
	bridge?.close();
	let status = code;
	try {
		const stopped = await stopClient(client, exited, graceMs);
		// After SIGHUP the terminal is gone; there is nothing to restore.
		if (signal !== "SIGHUP") restoreTerminalAfter(stopped);
		await runtime.dispose();
	} catch (error) {
		process.stderr.write(`octocode: session cleanup failed: ${errorMessage(error)}\n`);
		status ||= 1;
	}
	try {
		await drainDbWriters();
	} finally {
		exit(status);
	}
}
