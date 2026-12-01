import { type ClientConnection, methods, type SessionNotification } from "@agentclientprotocol/sdk";
import type { AcpOutput } from "./output.ts";

/** One session update of the turn in flight, as it arrives: thoughts and other sessions' updates never reach it. */
export type AcpTurnUpdate = (update: SessionNotification["update"]) => void;

export interface Turn {
	controller: AbortController;
	/** SDK protocol cancellation is sent only after the host captures owned descendants. */
	protocolCancel: AbortController;
	signal: AbortSignal;
	output: AcpOutput;
	onUpdate?: AcpTurnUpdate;
}

/**
 * Sends best-effort `session/cancel` when a prompt deadline expires, and terminates the wedged turn if the peer still
 * has not settled it within `graceMs` so `isBusy` and the child process cannot hang forever.
 */
export function reapTimedOutTurn(
	connection: ClientConnection | undefined,
	sessionId: string,
	lifetime: AbortSignal,
	graceMs: number,
	onWedged: () => void,
): () => void {
	if (connection && !connection.signal.aborted) {
		void connection.agent.notify(methods.agent.session.cancel, { sessionId }).catch(() => {});
	}
	const timer = setTimeout(onWedged, Math.max(graceMs, 1));
	timer.unref();
	const clear = () => {
		clearTimeout(timer);
		lifetime.removeEventListener("abort", clear);
	};
	if (lifetime.aborted) clear();
	else lifetime.addEventListener("abort", clear, { once: true });
	return clear;
}
