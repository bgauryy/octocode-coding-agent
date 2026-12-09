/**
 * The host's liveness beat: a `host.tick` frame each second while a run is active. It goes through the same event loop
 * as every other frame, so a client that hears nothing during a run knows the host is busy rather than that the client
 * froze (`crates/octocode-tui/WIRE.md` §4.11). Nothing is sent while idle.
 */

import { sharedClock } from "@octocodeai/octocode-common/clock";
import type { TerminalHostFrame } from "@octocodeai/octocode-contracts";

const BEAT_MS = 1000;

/** Starts the beat; the returned function stops it. The timer never keeps the process alive. */
export function startHostBeat(active: () => boolean, send: (frame: TerminalHostFrame) => void): () => void {
	return sharedClock.subscribe(
		() => {
			if (active()) send({ type: "host.tick" });
		},
		{ everyMs: BEAT_MS },
	);
}

/** Subscribes `startHostBeat` only while `session` is actively streaming, keeping 0 timers when idle. */
export function followSessionBeat(
	session: {
		readonly isStreaming: boolean;
		subscribe(listener: (event: { type: string }) => void, options?: { deltas?: boolean }): () => void;
	},
	active: () => boolean,
	send: (frame: TerminalHostFrame) => void,
): () => void {
	let stopTick: (() => void) | undefined;
	const sync = (running: boolean) => {
		if (running) {
			stopTick ??= startHostBeat(active, send);
		} else {
			stopTick?.();
			stopTick = undefined;
		}
	};
	sync(session.isStreaming);
	const unsub = session.subscribe(
		(event) => {
			if (event.type === "agent_start") sync(true);
			else if (event.type === "agent_end") sync(false);
		},
		{ deltas: false },
	);
	return () => {
		unsub();
		sync(false);
	};
}
