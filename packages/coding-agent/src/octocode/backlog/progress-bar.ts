import type { TaskTally } from "@octocodeai/octocode-contracts/backlogs";

/** Cells of the progress bar; a checklist shorter than this gets one cell per step. */
const BAR_CELLS = 6;

/** `▰▰▱▱`: closed steps (done or dropped) of `total`, at most `BAR_CELLS` cells. */
export function bar(done: number, total: number): string {
	const cells = Math.min(total, BAR_CELLS);
	const filled = Math.round((done / total) * cells);
	return "▰".repeat(filled) + "▱".repeat(cells - filled);
}

/** Every step of a tally, dropped ones included. */
export const tallyTotal = (tally: TaskTally): number => tally.todo + tally.ongoing + tally.done + tally.dropped;

/** `▰▰▱ 3/5` (` · 1 dropped`): an item's steps in one cell; undefined without steps. */
export function stepsCell(tally: TaskTally | undefined): string | undefined {
	const total = tally ? tallyTotal(tally) : 0;
	if (!tally || !total) return undefined;
	return `${bar(tally.done + tally.dropped, total)} ${tally.done}/${total}${tally.dropped ? ` · ${tally.dropped} dropped` : ""}`;
}
