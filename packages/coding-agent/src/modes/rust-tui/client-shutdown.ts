import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import type { AgentSessionRuntime } from "../../core/agent-session-runtime.ts";
import { drainDbWriters } from "../../storage/database.ts";
import { armShutdownDeadline } from "../rpc/shutdown-deadline.ts";
import type { Bridge } from "./bridge.ts";
import type { TerminalClient } from "./transport.ts";

interface SignalShutdown {
	runtime: AgentSessionRuntime;
	client: TerminalClient;
	/** Absent when the signal came before the handshake: nothing was bound. */
	bridge: Bridge | undefined;
	code: number;
	exit: (code: number) => void;
}

/**
 * A termination signal (the launcher stops its host with SIGTERM, `rpc-mode.ts`): close the channel, cancel the
 * dialogs, dispose, drain, exit with the signal's code. A hung dispose cannot outlive the deadline. The terminal is the
 * launcher's: it restores it.
 */
export async function shutdownOnSignal({ runtime, client, bridge, code, exit }: SignalShutdown) {
	armShutdownDeadline(code, undefined, exit as (code?: number) => never);
	client.kill();
	bridge?.close();
	let status = code;
	try {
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
