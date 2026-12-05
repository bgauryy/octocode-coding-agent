/**
 * The host's liveness beat: a `host.tick` frame each second while a run is active. It goes through the same event loop
 * as every other frame, so a client that hears nothing during a run knows the host is busy rather than that the client
 * froze (`crates/octocode-tui/WIRE.md` §4.11). Nothing is sent while idle.
 */

import type { TerminalHostFrame } from "@octocodeai/octocode-contracts";

const BEAT_MS = 1000;

/** Starts the beat; the returned function stops it. The timer never keeps the process alive. */
export function startHostBeat(active: () => boolean, send: (frame: TerminalHostFrame) => void): () => void {
	const timer = setInterval(() => {
		if (active()) send({ type: "host.tick" });
	}, BEAT_MS);
	timer.unref();
	return () => clearInterval(timer);
}
