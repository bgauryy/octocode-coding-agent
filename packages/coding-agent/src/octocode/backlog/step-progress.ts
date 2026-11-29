import type { TaskTally } from "@octocodeai/octocode-contracts/backlogs";

/** An item's steps done of those not dropped, or undefined when it has none. */
export function stepProgress(tally: TaskTally | undefined): { done: number; total: number } | undefined {
	if (!tally) return undefined;
	const total = tally.todo + tally.ongoing + tally.done;
	return total ? { done: tally.done, total } : undefined;
}
