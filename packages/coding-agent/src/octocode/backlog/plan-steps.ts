import type { Backlog } from "./context.ts";
import { stepProgress } from "./step-progress.ts";

/** The step goals a `backlogPlan` entry gives: a list of non-empty texts, or a refusal naming the shape. */
export function stepGoals(value: unknown): string[] {
	if (!Array.isArray(value) || value.some((goal) => typeof goal !== "string" || !goal.trim()))
		throw new Error('steps takes step goals in order, e.g. steps: ["write the test", "fix the parser"].');
	return value as string[];
}

/**
 * Appends `goals` as todo steps (`T<n>`) under item `ref`, in order, with the task store's own access rules; returns
 * the reply line: the refs added and the item's progress.
 */
export function addSteps(backlog: Pick<Backlog, "store" | "actor">, ref: string, goals: readonly string[]): string {
	const added = goals.map((goal) => backlog.store.tasks.add({ goal, item: ref }, backlog.actor).ref);
	const progress = stepProgress(backlog.store.tasks.counts().items[ref]);
	return `Steps added: ${added.join(", ")} (${progress?.done ?? 0}/${progress?.total ?? added.length} done).`;
}
