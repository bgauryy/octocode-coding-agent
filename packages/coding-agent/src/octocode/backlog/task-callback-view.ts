import type { BacklogTask, TaskCallback } from "@octocodeai/octocode-contracts/backlogs";
import { visibleControls } from "@octocodeai/octocode-common/sanitize";
import { clip } from "@octocodeai/octocode-common/clip";
import { callbackPlan } from "./tasks/callbacks.ts";

/** Work and callback queues both count as unfinished for handoffs and progress. */
export function unfinishedTask(task: BacklogTask): boolean {
	if (task.state === "todo" || task.state === "ongoing") return true;
	const plan = callbackPlan(task);
	return Boolean(plan?.next ?? plan?.refusal);
}

/** Compact status for boards; the next prompt is expanded only when an agent reads or advances the task. */
export function callbackStatus(task: BacklogTask): string {
	if (!task.callbacks) return "";
	return (["before", "after"] as const)
		.map((phase) => {
			const queue = task.callbacks![phase];
			return `${phase} ${queue.filter((p) => p.completed).length}/${queue.length}`;
		})
		.join(" · ");
}

/** A bounded evidence line for an explicit task lookup, including after the final acknowledgement. */
export function lastReceipt(task: BacklogTask): string {
	if (!task.callbacks) return "";
	for (const phase of ["after", "before"] as const) {
		const queue: TaskCallback[] = task.callbacks[phase];
		const index = queue.findLastIndex((entry) => entry.completed);
		const receipt = queue[index]?.completed;
		if (receipt)
			return `\nLast receipt (${phase} ${index + 1}, ${clip(visibleControls(receipt.by), 64)}): ${clip(visibleControls(receipt.result).replace(/\s+/g, " "), 240)}`;
	}
	return "";
}

export function callbackNext(task: BacklogTask): string {
	const plan = callbackPlan(task);
	if (plan?.refusal) return `\nCallback queue needs recovery: reopen ${task.ref} before resuming its prompts.`;
	const next = plan?.next;
	if (!next) return "";
	if (task.state === "todo")
		return `\nStart ${task.ref} with backlog step, stage: start. Use the returned version for the first receipt.\nFirst callback preview: ${visibleControls(next.prompt)}`;
	return `\nNext callback (${next.phase} ${next.index + 1}, index ${next.index}; task v${task.version}):\n${visibleControls(next.prompt)}\nAfter interruption, verify external effects before retrying. Complete any remaining work, then acknowledge with backlog step, id ${task.ref}, callback: ${JSON.stringify({ phase: next.phase, index: next.index })}, version: ${task.version}, note: result and checks.`;
}
