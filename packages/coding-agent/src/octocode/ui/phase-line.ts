import type { FeatureSetup } from "../../core/features/index.ts";
import { registerPhaseFeed } from "./phase-feed.ts";

/**
 * Publishes session phase facts (`session.phase`); the Rust terminal client (`ui::working`) renders the phase line
 * natively on its own motion clock without Node `animationClock` IPC frames.
 */
export function registerPhaseLine(api: FeatureSetup): void {
	registerPhaseFeed(api);
}
