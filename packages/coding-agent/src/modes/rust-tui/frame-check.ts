/** Host-frame schema checks before a frame leaves, so contract drift fails in the host, not in the client. */

import type { TerminalHostFrame } from "@octocodeai/octocode-contracts";
import { TerminalHostFrameSchema } from "@octocodeai/octocode-contracts";
import { Errors } from "typebox/value";

/** The frames that carry a stream of messages: the one kind not checked in production, for it is the hot path. */
const isStreamFrame = (frame: TerminalHostFrame): boolean => frame.type === "event" || frame.type === "snapshot";

const checksWire = (frame: TerminalHostFrame): boolean =>
	!isStreamFrame(frame) || Boolean(process.env.VITEST) || process.env.NODE_ENV === "test";

/** Throws on the first schema error of a frame that is checked; every low-rate frame is, always. */
export function assertHostFrame(frame: TerminalHostFrame): void {
	if (!checksWire(frame)) return;
	const [first] = Errors(TerminalHostFrameSchema, frame);
	if (first) throw new Error(`Invalid ${frame.type} frame at ${first.instancePath || "/"}: ${first.message}`);
}
