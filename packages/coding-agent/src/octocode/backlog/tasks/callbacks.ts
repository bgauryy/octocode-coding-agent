import type {
	BacklogTask,
	TaskCallbackAck,
	TaskCallbackInput,
	TaskCallbackPlan,
	TaskCallbacks,
	TaskState,
} from "@octocodeai/octocode-contracts/backlogs";
import { storedText } from "@octocodeai/octocode-common/sanitize";
import { requireRustCoreNapi } from "../../../core/rust-core/napi-bridge.ts";
import { refuseSecrets } from "../item.ts";
import { TaskError } from "./errors.ts";

/** Input contains prompts only: callers cannot forge stored receipts. */
export function callbackQueue(input: TaskCallbackInput): TaskCallbacks {
	if (
		!input ||
		typeof input !== "object" ||
		Array.isArray(input) ||
		Object.keys(input).some((key) => !["before", "after"].includes(key))
	)
		throw new TaskError("callbacks takes before and after arrays of prompts.");
	const queue = (phase: "before" | "after") => {
		const { [phase]: prompts = [] } = input;
		const invalid = () =>
			new TaskError(`callbacks.${phase} takes up to 32 non-empty prompts, each at most 16384 bytes.`);
		if (!Array.isArray(prompts) || prompts.length > 32) throw invalid();
		// Array.from visits sparse slots too, so missing prompts cannot become null receipts in storage.
		return Array.from(prompts, (prompt) => {
			if (typeof prompt !== "string" || !prompt.trim() || Buffer.byteLength(prompt) > 16_384) throw invalid();
			const text = storedText(prompt);
			if (!text) throw new TaskError("A callback prompt needs visible text.");
			refuseSecrets({ prompt: text });
			return { prompt: text };
		});
	};
	const callbacks = { before: queue("before"), after: queue("after") };
	if ([...callbacks.before, ...callbacks.after].reduce((bytes, p) => bytes + Buffer.byteLength(p.prompt), 0) > 65_536)
		throw new TaskError("A task's callback prompts total at most 65536 bytes.");
	return callbacks;
}

/** The Rust rule alone advances the queue. Its result is persisted in the task's write transaction. */
export function callbackPlan(
	task: Pick<BacklogTask, "state" | "callbacks">,
	nextState = task.state,
	ack?: TaskCallbackAck & { result: string; by: string; at: number },
	configure?: TaskCallbacks,
): TaskCallbackPlan | undefined {
	if (!task.callbacks && !configure) {
		if (ack) throw new TaskError("This task has no callbacks.");
		return undefined;
	}
	return JSON.parse(
		requireRustCoreNapi().taskCallbackPlan(
			JSON.stringify({
				state: task.state,
				nextState,
				callbacks: task.callbacks ?? { before: [], after: [] },
				...(configure ? { configure } : {}),
				...(ack ? { ack } : {}),
			}),
		),
	) as TaskCallbackPlan;
}

export function callbackWrite(
	task: BacklogTask,
	state: TaskState,
	input: { callbacks?: TaskCallbackInput; callback?: TaskCallbackAck; result?: string; version?: number },
	by: string,
	at: number,
): TaskCallbacks | undefined {
	if (input.callback && input.version === undefined)
		throw new TaskError("A callback acknowledgement needs the task version you read.");
	const plan = callbackPlan(
		task,
		state,
		input.callback ? { ...input.callback, result: storedText(input.result), by, at } : undefined,
		input.callbacks === undefined ? undefined : callbackQueue(input.callbacks),
	);
	if (plan?.refusal) {
		const reason = {
			before_pending: "Finish the before callbacks before completing this task.",
			out_of_order: "Acknowledge only the next callback, with its phase and index.",
			not_running: "Start the task before acknowledging before callbacks; after callbacks follow done.",
			already_started: "Configure callbacks on an unstarted todo task.",
		}[plan.refusal];
		throw new TaskError(`${task.ref}: ${reason}`);
	}
	return plan?.callbacks;
}
