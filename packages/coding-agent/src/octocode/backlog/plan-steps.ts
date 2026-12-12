import type { Backlog } from "./context.ts";
import { stepProgress } from "./step-progress.ts";
import type { AddTaskInput } from "./tasks/inputs.ts";
import { callbackQueue } from "./tasks/callbacks.ts";

type Step = Pick<AddTaskInput, "goal" | "callbacks">;

/** The step goals a `backlogPlan` entry gives: a list of non-empty texts, or a refusal naming the shape. */
export function stepGoals(value: unknown): Step[] {
	if (!Array.isArray(value)) throw new Error("steps takes goals or {goal, callbacks: {before?, after?}} in order.");
	return value.map((entry) => {
		if (typeof entry === "string" && entry.trim()) return { goal: entry };
		if (
			!entry ||
			typeof entry !== "object" ||
			Array.isArray(entry) ||
			typeof entry.goal !== "string" ||
			!entry.goal.trim() ||
			Object.keys(entry).some((key) => !["goal", "callbacks"].includes(key))
		)
			throw new Error(
				"steps takes step goals as non-empty strings or objects with a goal and optional before/after callback arrays.",
			);
		if (entry.callbacks !== undefined) callbackQueue(entry.callbacks);
		return entry as Step;
	});
}

/**
 * Appends `goals` as todo steps (`T<n>`) under item `ref`, in order, with the task store's own access rules; returns
 * the reply line: the refs added and the item's progress.
 */
export function addSteps(backlog: Pick<Backlog, "store" | "actor">, ref: string, goals: readonly Step[]): string {
	const added = goals.map((step) => backlog.store.tasks.add({ ...step, item: ref }, backlog.actor).ref);
	const progress = stepProgress(backlog.store.tasks.counts().items[ref]);
	return `Steps added: ${added.join(", ")} (${progress?.done ?? 0}/${progress?.total ?? added.length} done).`;
}
