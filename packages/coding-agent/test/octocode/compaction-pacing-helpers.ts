import type { CompactionPacingPlan } from "@octocodeai/octocode-ai";
import type { CompactionPacing } from "../../src/octocode/compaction/pacing-state.ts";

/** The Rust pacing plan's constants (`crates/octocode-core-ai/src/policy/context.rs`), as the tests expect them. */
export const THRASH_TURNS = 3;
export const THRASH_STREAK = 3;
export const RECOVERY_BAND = 0.8;

/** A 200 000 window with a 16 384 reserve compacts at 180 000; its recovery band ends at 144 000. */
const measure = (contextTokens: number) => ({
	contextWindow: 200_000,
	settings: { reserveTokens: 16_384 },
	contextTokens,
});

/** Records a finished compaction that left the context inside the recovery band, or above it (`recovered` false). */
export function compacted(
	pacing: CompactionPacing,
	manual = false,
	item = false,
	recovered = true,
): CompactionPacingPlan {
	return pacing.record({ kind: "compacted", manual, item }, measure(recovered ? 100_000 : 170_000));
}

/** Whether an automatic compaction is refused now; `ignoreBand`: an overflow or agent-requested one. */
export function tripped(pacing: CompactionPacing, ignoreBand = false): boolean {
	const plan = pacing.plan();
	return ignoreBand ? plan.stopForced : plan.stopThreshold;
}
