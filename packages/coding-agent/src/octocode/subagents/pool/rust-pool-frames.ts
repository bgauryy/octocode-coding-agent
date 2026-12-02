import type { Usage } from "@octocodeai/octocode-ai";
import { reportOutcome } from "../report-outcome.ts";
import type { RequestBudget } from "../budget.ts";
import { noAnswerError, type SubagentOutcome } from "../process/outcome.ts";
import type { ChildRun } from "../process/run-phase.ts";
import type { CostMeter } from "./hosted-run.ts";
import type { PoolEventFrame } from "./rust-pool-types.ts";
import { toUsage } from "./rust-pool-types.ts";

/** One pooled run the executor is waiting on, as the event frames update it. */
export interface ActivePoolRun {
	readonly run: ChildRun;
	/** What the run host's model replies billed. */
	readonly cost: CostMeter;
	/** Steers the run once at its soft request limit; the Rust loop's own `maxRequests` is the hard stop. */
	readonly budget: RequestBudget;
	/** Replies the model has finished in this run. */
	replies: number;
	/** A tool ran since the last reply ended: that reply asked for tools, so the run goes on. */
	toolsSinceReply: boolean;
	usage: Usage;
	responded: boolean;
	working: boolean;
	lastActivityAt: number;
	stalling?: boolean;
	resolve: (outcome: SubagentOutcome) => void;
	reject: (error: Error) => void;
	cleanupAbort: () => void;
	release: () => void;
}

/** Folds a `progress` frame into its run: usage, the soft request budget, and the display callback. */
export function applyProgressFrame(entry: ActivePoolRun, frame: Extract<PoolEventFrame, { type: "progress" }>): void {
	entry.lastActivityAt = Date.now();
	if (frame.usage) entry.usage = toUsage(frame.usage, entry.cost.total);
	if (frame.phase === "tool_start") entry.toolsSinceReply = true;
	if (frame.usage) {
		// Usage arrives once per finished reply, after its tools ran.
		entry.replies += 1;
		const continues = entry.toolsSinceReply;
		entry.toolsSinceReply = false;
		entry.budget.onReply(entry.replies, continues);
	}
	const firstResponse = !entry.responded && frame.phase === "responding";
	if (firstResponse) entry.responded = true;
	try {
		entry.run.onProgress({
			usage: entry.usage,
			...(frame.phase === "tool_start" && frame.toolName ? { activity: `→ ${frame.toolName}` } : {}),
			...(frame.phase === "denied" ? { denied: true } : {}),
			...(firstResponse ? { responding: true } : {}),
		});
	} catch {
		// Display-only callback
	}
}

/** Closes a settled run's callbacks, then resolves or rejects it from the `run_settled` frame. */
export function settleRunFrame(entry: ActivePoolRun, frame: Extract<PoolEventFrame, { type: "run_settled" }>): void {
	entry.cleanupAbort();
	entry.working = false;
	entry.run.workingChanged?.();
	try {
		entry.run.settled?.();
	} catch {
		// Ignore
	}
	entry.run.exited?.();

	if (frame.cancelled && entry.run.signal?.aborted) {
		entry.reject(new Error("Subagent cancelled"));
		return;
	}
	const usage = toUsage(frame.usage, entry.cost.total);
	const outcome = reportOutcome(frame.text);
	const error = frame.error ?? (!frame.text.trim() ? noAnswerError(undefined) : undefined);
	entry.resolve({
		text: frame.text,
		...(outcome ? { outcome: outcome.status, outcomeSource: outcome.source } : {}),
		usage,
		...(error ? { error } : {}),
	});
}
