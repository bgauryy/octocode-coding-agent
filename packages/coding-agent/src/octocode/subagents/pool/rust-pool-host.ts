import type { HostPortFrame, HostPortRegistry, HostRunScope } from "../../../core/rust-core/host-ports.ts";
import type { PoolEventFrame } from "./rust-pool-types.ts";

/**
 * Serves the host channel frames of the addon's event stream on `registry`: `host_call` runs the port's handler and
 * answers through `send`, `host_cancel` aborts it. Returns true when the frame was one of these (nothing else to do
 * with it).
 */
export function routeHostFrame(
	registry: HostPortRegistry,
	frame: PoolEventFrame,
	send: (frame: HostPortFrame) => boolean,
	runs?: HostRunScope,
): boolean {
	if (frame.type !== "host_call" && frame.type !== "host_cancel") return false;
	void registry.dispatch(frame, send, runs);
	return true;
}
