/** Host-frame schema checks before a frame leaves, so contract drift fails in the host, not in the client. */

import type { TerminalHostFrame } from "@octocodeai/octocode-contracts";
import { TerminalHostFrameSchema } from "@octocodeai/octocode-contracts";
import { compileLazily } from "../../utils/compile-lazily.ts";

const frameValidator = compileLazily(TerminalHostFrameSchema);

/** Schema checks run in tests and when `OCTOCODE_CHECK_WIRE` is set, skipping production per-frame validation overhead. */
export const shouldCheckWireFrames = (): boolean =>
	Boolean(process.env.VITEST || process.env.NODE_ENV === "test" || process.env.OCTOCODE_CHECK_WIRE);

/** Throws on the first schema error when wire validation is enabled. */
export function assertHostFrame(frame: TerminalHostFrame): void {
	if (!shouldCheckWireFrames()) return;
	const frameType = frame.type;
	const validator = frameValidator();
	if (validator.Check(frame)) return;
	const [first] = validator.Errors(frame);
	if (first) throw new Error(`Invalid ${frameType} frame at ${first.instancePath || "/"}: ${first.message}`);
}
