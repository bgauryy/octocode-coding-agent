import { callbackStatus } from "./task-callback-view.ts";
import type { TaskTally } from "@octocodeai/octocode-contracts/backlogs";
import type { BacklogStore, Item } from "./store.ts";
import { sessionTaskTally } from "./format.ts";
import { bar, tallyTotal } from "./progress-bar.ts";

/** The step shown beside the count: its goal and, for an item's step, the item (`B12`). */
export interface CurrentStep {
	goal: string;
	item?: string;
}

/** The step's goal is cut to this many characters, so the count and bar keep their room in the footer. */
const GOAL_CHARS = 48;

/**
 * The step this session works on: the first ongoing one, else the next to do, among its own steps and those of the
 * items it holds (ongoing, assigned to it), its own first.
 */
export function currentStep(store: BacklogStore, self: string): CurrentStep | undefined {
	const [step] = store.tasks.tracked(self, true);
	if (!step) return undefined;
	return {
		goal: `${step.callbacks ? `${callbackStatus(step)} · ` : ""}${step.goal}`,
		...(step.owner.kind === "item" ? { item: step.owner.ref } : {}),
	};
}

/** Separates the count from the step, so the footer can drop the step first (`footer/rows.ts`). */
export const STEP_SEPARATOR = " · ▶ ";

/**
 * `▰▰▱▱ 2/4 steps · 1 dropped · ▶ B12 Run the focused tests`. Dropped steps stay in the denominator and are named
 * separately; an empty checklist has no chip.
 */
export function progressText(
	tally: TaskTally,
	current?: CurrentStep,
	unit: "steps" | "items" = "steps",
): string | undefined {
	const total = tallyTotal(tally);
	if (!total) return undefined;
	const count = `${bar(tally.done + tally.dropped, total)} ${tally.done}/${total} ${unit}${tally.dropped ? ` · ${tally.dropped} dropped` : ""}`;
	if (!current) return count;
	const goal = current.goal.replace(/\s+/g, " ").trim();
	const shown = goal.length > GOAL_CHARS ? `${goal.slice(0, GOAL_CHARS - 1)}…` : goal;
	return `${count}${STEP_SEPARATOR}${current.item ? `${current.item} ` : ""}${shown}`;
}

/**
 * Active backlog items (`B<n>`) belonging to this session's current wave: when this session holds (or spawned) at
 * least one ongoing non-epic item, returns the non-epic, non-closed items under each active parent epic plus any
 * standalone items of this session, ordered by item sequence.
 */
export function sessionWaveItems(store: BacklogStore, self: string): Item[] {
	const { items: ongoing } = store.list({ states: ["ongoing"], limit: 50 });
	const ownOngoing = ongoing.filter(
		(item) => item.type !== "epic" && !item.closed && (item.assignee === self || item.sourceSession === self),
	);
	if (ownOngoing.length === 0) return [];
	const byRef = new Map<string, Item>();
	const epicIds = new Set<string>();
	let hasStandalone = false;
	for (const item of ownOngoing) {
		byRef.set(item.ref, item);
		if (item.parentId) epicIds.add(item.parentId);
		else hasStandalone = true;
	}
	for (const epicId of epicIds) {
		const { items: children } = store.list({
			parentId: epicId,
			states: ["ongoing", "todo", "done"],
			limit: 200,
		});
		for (const child of children) {
			if (child.type !== "epic" && !child.closed) byRef.set(child.ref, child);
		}
		if (children.length === 0) {
			const { items: proposed } = store.list({ parentId: epicId, states: ["backlog"], limit: 50 });
			for (const child of proposed) {
				if (child.type !== "epic" && !child.closed && child.sourceSession === self) byRef.set(child.ref, child);
			}
		}
	}
	if (hasStandalone) {
		const { items: todoItems } = store.list({ states: ["todo"], limit: 200 });
		const { items: doneItems } = store.list({ states: ["done"], sort: "updated", limit: 200 });
		for (const item of [...todoItems, ...doneItems]) {
			if (
				item.type !== "epic" &&
				!item.closed &&
				!item.parentId &&
				(item.sourceSession === self || item.assignee === self)
			) {
				byRef.set(item.ref, item);
			}
		}
	}
	const foreignOngoing = (item: Item) =>
		item.state === "ongoing" && Boolean(item.assignee && item.assignee !== self) ? 1 : 0;
	return [...byRef.values()].sort((a, b) => foreignOngoing(a) - foreignOngoing(b) || a.seq - b.seq);
}

/** Formats footer progress (`▰▰▱▱ 2/4 items · ▶ B12 …`) for a wave of backlog items. */
export function waveItemsProgressText(items: readonly Item[]): string | undefined {
	if (items.length === 0) return undefined;
	let done = 0;
	let ongoing = 0;
	let todo = 0;
	for (const item of items) {
		if (item.state === "done") done += 1;
		else if (item.state === "ongoing") ongoing += 1;
		else todo += 1;
	}
	const active = items.find((item) => item.state === "ongoing") ?? items.find((item) => item.state !== "done");
	const current = active ? { item: active.ref, goal: active.title } : undefined;
	return progressText({ done, ongoing, todo, dropped: 0 }, current, "items");
}

/** The footer's step/item progress chip for this session. */
export function sessionProgressText(store: BacklogStore, self: string, ongoingCount?: number): string | undefined {
	const taskTally = sessionTaskTally(store, self);
	if (tallyTotal(taskTally) > 0) return progressText(taskTally, currentStep(store, self), "steps");
	if ((ongoingCount ?? store.counts().items.ongoing) === 0) return undefined;
	return waveItemsProgressText(sessionWaveItems(store, self));
}
