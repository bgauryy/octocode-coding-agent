import type { RunHostParent } from "./session.ts";

/**
 * What a run host takes from this process when the product starts it: the native feature set every session of the
 * product registers and the terminal-layer pieces `modes/` owns. Loaded on first use, because the set composes the
 * whole `octocode/` feature, which imports the router that calls this.
 */
export async function defaultRunHostParent(): Promise<RunHostParent> {
	const { NATIVE_FEATURES } = await import("../../../main/native-features.ts");
	const { HEADLESS_PORTS } = await import("../../../main/run-host-ports.ts");
	return { nativeFeatures: NATIVE_FEATURES, headless: HEADLESS_PORTS };
}
