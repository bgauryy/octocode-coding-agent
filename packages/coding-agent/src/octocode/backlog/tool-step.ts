import { storedText } from "@octocodeai/octocode-common/sanitize";
import { textResult } from "../shared/util.ts";
import type { Backlog } from "./context.ts";
import { taskLine } from "./task-format.ts";
import { TaskError } from "./tasks/reads.ts";
import { taskProgressState, type TaskCallbackAck } from "@octocodeai/octocode-contracts/backlogs";
import { callbackNext } from "./task-callback-view.ts";

/** Report one existing step's result; item completion stays a separate, verified operation. */
export function completeStep(
	backlog: Backlog,
	args: { id?: string; note?: string; version?: number; stage?: "start" | "done"; callback?: TaskCallbackAck },
): ReturnType<typeof textResult> {
	if (!args.id || !/^\s*T\d{1,9}\s*$/i.test(args.id)) throw new TaskError("step needs a task id, e.g. T12.");
	const result = storedText(args.note);
	if (args.callback && args.stage) throw new TaskError("Use stage or callback, not both.");
	if (!result.trim() && args.stage !== "start")
		throw new TaskError("step needs note: the result and check evidence for the completed step.");
	const before = backlog.store.tasks.get(args.id);
	if (!before) throw new TaskError(`No task ${args.id}.`);
	if (before.state === "dropped")
		throw new TaskError(`${before.ref} was dropped: reopen it on the backlog board first.`);
	if (args.stage === "start" && before.state === "done") {
		if (taskProgressState(before) === "ongoing")
			throw new TaskError(
				`${before.ref} has pending after callbacks. Use backlog get with id ${before.ref} to resume without clearing receipts.`,
			);
		throw new TaskError("Reopen the task before starting it.");
	}
	const task = backlog.store.tasks.update(
		before.ref,
		{
			state: args.callback ? before.state : args.stage === "start" ? "ongoing" : "done",
			...(args.stage === "start" ? {} : { result }),
			...(args.callback ? { callback: args.callback } : {}),
			version: args.callback ? args.version : (args.version ?? before.version),
		},
		backlog.actor,
	);
	const siblings = backlog.store.tasks.list(
		task.owner.kind === "item" ? { item: task.owner.ref } : { session: task.owner.id },
	);
	const done = siblings.filter((step) => taskProgressState(step) === "done").length;
	const dropped = siblings.filter((step) => step.state === "dropped").length;
	const progress = { done, dropped, open: siblings.length - done - dropped, total: siblings.length };
	return textResult(
		`${task.ref} → ${taskProgressState(task)} · ${done}/${progress.total} steps done${dropped ? ` (${dropped} dropped)` : ""}\n${taskLine(task)}${callbackNext(task)}`,
		{ task, progress },
	);
}
