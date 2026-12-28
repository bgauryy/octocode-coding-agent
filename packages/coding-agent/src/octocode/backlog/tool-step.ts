import { storedText } from "@octocodeai/octocode-common/sanitize";
import { textResult } from "../shared/util.ts";
import type { Backlog } from "./context.ts";
import { taskLine } from "./task-format.ts";
import { TaskError } from "./tasks/reads.ts";
import { taskProgressState, type BacklogTask, type TaskCallbackAck } from "@octocodeai/octocode-contracts/backlogs";
import { callbackNext } from "./task-callback-view.ts";

interface StepArgs {
	id?: string;
	note?: string;
	version?: number;
	stage?: "start" | "done";
	callback?: TaskCallbackAck;
}

/** An item id given for a step: its one open plain step is reported, with a warning; otherwise the open steps are named. */
function stepItem(backlog: Backlog, args: StepArgs, id: string): ReturnType<typeof textResult> {
	const item = backlog.store.get(id);
	if (!item) throw new TaskError("step needs a task id, e.g. T12.");
	const open = backlog.store.tasks
		.list({ item: item.ref })
		.filter((task) => task.state === "todo" || task.state === "ongoing");
	const [only] = open;
	if (open.length === 1 && only && !only.callbacks) {
		const result = completeStep(backlog, { ...args, id: only.ref, version: undefined });
		const warning = `Warning: ${item.ref} is an item id; stepped its only open task ${only.ref} (pass ${only.ref} directly).`;
		return { ...result, content: [{ type: "text" as const, text: `${result.content[0]?.text ?? ""}\n${warning}` }] };
	}
	if (open.length === 0)
		throw new TaskError(
			`step needs a task id: ${item.ref} has no open steps (use op "note" for progress or "done" to finish ${item.ref}).`,
		);
	throw new TaskError(
		`step needs a task id, not ${item.ref}. Open steps on ${item.ref}: ${open.map((task) => `${task.ref} [${taskProgressState(task)}] v${task.version}`).join(", ")}.`,
	);
}

/**
 * The version a plain step writes at, and the warning it earns: a step carries no concurrency risk of its own, so a
 * version that is the parent item's (higher) or an older one of the step with its goal and state untouched is applied
 * rather than refused.
 */
function lenientVersion(
	backlog: Backlog,
	before: BacklogTask,
	version: number | undefined,
): { version: number; note?: string } {
	if (version === undefined || version === before.version) return { version: before.version };
	if (before.state === "done" || before.state === "dropped") return { version: version };
	if (version > before.version)
		return {
			version: before.version,
			note: `${before.ref} was at v${before.version} (you sent v${version}, likely its item's version)`,
		};
	const rows = backlog.store
		.audit(before.ref, 100)
		.filter(
			(event) =>
				event.entity === "backlog_tasks" && typeof (event.after as { version?: unknown } | null)?.version === "number",
		)
		.filter((event) => (event.after as { version: number }).version > version)
		.sort((a, b) => (a.after as { version: number }).version - (b.after as { version: number }).version);
	const first = rows[0]?.before as { version?: number; goal?: string } | null | undefined;
	const closed = rows.some((row) => {
		const state = (row.after as { state?: string } | null)?.state;
		return state === "done" || state === "dropped";
	});
	if (first?.version === version && first.goal === before.goal && !closed)
		return { version: before.version, note: `${before.ref} moved v${version} → v${before.version} (goal unchanged)` };
	return { version };
}

/** Report one existing step's result; item completion stays a separate, verified operation. */
export function completeStep(backlog: Backlog, args: StepArgs): ReturnType<typeof textResult> {
	if (args.id && /^\s*B\d{1,9}\s*$/i.test(args.id)) return stepItem(backlog, args, args.id.trim());
	if (!args.id || !/^\s*T\d{1,9}\s*$/i.test(args.id)) throw new TaskError("step needs a task id, e.g. T12.");
	const result = storedText(args.note);
	if (args.callback && args.stage) throw new TaskError("Use stage or callback, not both.");
	// The declaration cannot carry `minimum` (a strict provider rejects it), so the run refuses a negative index.
	if (args.callback && !(Number.isInteger(args.callback.index) && args.callback.index >= 0))
		throw new TaskError(
			`callback.index is ${args.callback.index}: use 0 or more, as the Next callback line shows it. Nothing was acknowledged.`,
		);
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
	const sent = args.version !== undefined && args.version !== before.version ? ` (you sent v${args.version})` : "";
	if (!args.callback) {
		const repeat =
			args.stage === "start"
				? taskProgressState(before) === "ongoing" && before.assignee === backlog.actor.id
				: before.state === "done" && taskProgressState(before) === "done" && before.result === result;
		if (repeat) {
			// Same access rule as a write, without changing anything.
			backlog.store.tasks.update(
				before.ref,
				{ state: before.state, ...(args.stage === "start" ? {} : { result }) },
				backlog.actor,
			);
			const state = args.stage === "start" ? "ongoing" : "done";
			const warning =
				args.stage === "start" || sent
					? `\nWarning: ${before.ref} is already ${state} at v${before.version}${sent}; nothing changed.`
					: "";
			return withProgress(backlog, before, warning);
		}
	}
	const lenient = args.callback ? undefined : lenientVersion(backlog, before, args.version);
	const task = backlog.store.tasks.update(
		before.ref,
		{
			state: args.callback ? before.state : args.stage === "start" ? "ongoing" : "done",
			...(args.stage === "start" ? {} : { result }),
			...(args.callback ? { callback: args.callback } : {}),
			version: args.callback ? args.version : lenient?.version,
		},
		backlog.actor,
	);
	return withProgress(
		backlog,
		task,
		lenient?.note ? `\nWarning: ${lenient.note}; applied step (now v${task.version}).` : "",
	);
}

function withProgress(backlog: Backlog, task: BacklogTask, warning: string): ReturnType<typeof textResult> {
	const siblings = backlog.store.tasks.list(
		task.owner.kind === "item" ? { item: task.owner.ref } : { session: task.owner.id },
	);
	const done = siblings.filter((step) => taskProgressState(step) === "done").length;
	const dropped = siblings.filter((step) => step.state === "dropped").length;
	const progress = { done, dropped, open: siblings.length - done - dropped, total: siblings.length };
	return textResult(
		`${task.ref} → ${taskProgressState(task)} · ${done}/${progress.total} steps done${dropped ? ` (${dropped} dropped)` : ""}\n${taskLine(task)} · v${task.version}${callbackNext(task)}${warning}`,
		{ task, progress },
	);
}
