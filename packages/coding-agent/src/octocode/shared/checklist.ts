import { SEPARATOR } from "@octocodeai/octocode-common/terminal-colors";
import { type BacklogTask, taskProgressState } from "@octocodeai/octocode-contracts/backlogs";
import type { ChecklistItem, ChecklistItemState } from "@octocodeai/octocode-contracts";
import type { Member } from "@octocodeai/octocode-contracts/team";
import { createStore, type StoreApi } from "zustand/vanilla";
import type { WorkRow } from "./running-work.ts";

/** Compact callback queue status (`before X/Y · after A/B`), shared by boards and the live checklist. */
export function formatTaskCallbacks(task: BacklogTask): string {
	if (!task.callbacks) return "";
	return (["before", "after"] as const)
		.map((phase) => {
			const queue = task.callbacks![phase];
			return `${phase} ${queue.filter((p) => p.completed).length}/${queue.length}`;
		})
		.join(SEPARATOR);
}

export interface ChecklistState {
	steps: readonly ChecklistItem[];
	agents: readonly ChecklistItem[];
}

export type ChecklistStore = StoreApi<ChecklistState>;

export function createChecklistStore(): ChecklistStore {
	return createStore<ChecklistState>()(() => ({ steps: [], agents: [] }));
}

const stores = new WeakMap<object, ChecklistStore>();

/** The live task checklist store for the session `owner` belongs to (steps from backlog, subagents from team). */
export function checklistOf(owner: object): ChecklistStore {
	let store = stores.get(owner);
	if (!store) {
		store = createChecklistStore();
		stores.set(owner, store);
	}
	return store;
}

const clampStartedAt = (value: number | undefined): number | undefined =>
	value === undefined || !Number.isFinite(value) ? undefined : Math.max(0, Math.trunc(value));

function checklistKey(items: readonly ChecklistItem[]): string {
	return items
		.map(
			(item) => `${item.id}\0${item.label}\0${item.state}\0${item.kind}\0${item.detail ?? ""}\0${item.startedAt ?? ""}`,
		)
		.join("\n");
}

function preserveRunningStart(
	previous: readonly ChecklistItem[],
	next: readonly ChecklistItem[],
	keepWhileWaiting: boolean,
): ChecklistItem[] {
	const prevById = new Map(previous.map((item) => [item.id, item]));
	const timed = (state: ChecklistItemState) => state === "running" || (keepWhileWaiting && state === "waiting");
	return next.map((item) => {
		if (!timed(item.state)) {
			const { startedAt: _drop, ...rest } = item;
			return rest;
		}
		const prev = prevById.get(item.id);
		const preserved = prev && timed(prev.state) && prev.startedAt !== undefined ? prev.startedAt : item.startedAt;
		const startedAt = clampStartedAt(preserved);
		const { startedAt: _old, ...rest } = item;
		return startedAt !== undefined ? { ...rest, startedAt } : rest;
	});
}

/** Publishes active backlog steps to `store`, preserving each running step's first-seen `startedAt`; an unchanged list notifies nobody. */
export function publishChecklistSteps(store: ChecklistStore, steps: readonly ChecklistItem[]): void {
	const normalized = preserveRunningStart(store.getState().steps, steps, false);
	if (checklistKey(store.getState().steps) === checklistKey(normalized)) return;
	store.setState({ steps: normalized });
}

/** Publishes active/wave subagents to `store`, preserving each active subagent's first-seen `startedAt`; an unchanged list notifies nobody. */
export function publishChecklistAgents(store: ChecklistStore, agents: readonly ChecklistItem[]): void {
	const normalized = preserveRunningStart(store.getState().agents, agents, true);
	if (checklistKey(store.getState().agents) === checklistKey(normalized)) return;
	store.setState({ agents: normalized });
}

/** Combined checklist rows in display order: backlog steps first (in position order), then subagents. */
export function checklistItems(state: ChecklistState): ChecklistItem[] {
	return [...state.steps, ...state.agents];
}

function taskState(task: BacklogTask): ChecklistItemState {
	switch (taskProgressState(task)) {
		case "done":
			return "done";
		case "ongoing":
			return "running";
		case "dropped":
			return "stopped";
		default:
			return "pending";
	}
}

export interface TaskChecklistOptions {
	/** Prefix item-owned steps with `${ref} · ` when multiple backlog items contribute steps. */
	includeOwnerRef?: boolean;
}

/** Maps a backlog task (`T<n>`) into a checklist row (`detail` carries only live callback status, never the item ref). */
export function taskToChecklistItem(task: BacklogTask, options?: TaskChecklistOptions): ChecklistItem {
	const state = taskState(task);
	const goal = task.goal.replace(/\s+/g, " ").trim();
	const label = options?.includeOwnerRef && task.owner.kind === "item" ? `${task.owner.ref}${SEPARATOR}${goal}` : goal;
	const detail = state === "running" && task.callbacks ? formatTaskCallbacks(task) || undefined : undefined;
	const startedAt = state === "running" ? clampStartedAt(task.updatedAt) : undefined;
	return {
		id: task.ref,
		label,
		state,
		kind: "step",
		...(detail ? { detail } : {}),
		...(startedAt !== undefined ? { startedAt } : {}),
	};
}

/** Maps a wave's active-owner tasks into checklist rows, omitting `dropped` steps and prefixing item refs only when multiple items have steps. */
export function tasksToChecklistItems(tasks: readonly BacklogTask[]): ChecklistItem[] {
	const kept = tasks.filter((task) => taskProgressState(task) !== "dropped");
	const itemRefs = new Set(kept.flatMap((task) => (task.owner.kind === "item" ? [task.owner.ref] : [])));
	const includeOwnerRef = itemRefs.size > 1;
	return kept.map((task) => taskToChecklistItem(task, { includeOwnerRef }));
}

export interface BacklogItemChecklistSource {
	readonly ref: string;
	readonly title: string;
	readonly state: "ongoing" | "todo" | "backlog" | "done";
	readonly assignee?: string;
	readonly startedAt?: number;
	readonly updatedAt: number;
}

export interface BacklogItemChecklistMark {
	readonly workers?: readonly string[];
	readonly steps?: { readonly done: number; readonly total: number };
	readonly blockedBy?: readonly string[];
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function compactOwner(id: string): string {
	return UUID_RE.test(id) ? `session-${id.slice(-6)}` : id;
}

/** Maps active Epic/session backlog items (`B<n>`) into live checklist rows when no `T<n>` sub-steps exist. */
export function backlogItemsToChecklistItems(
	items: readonly BacklogItemChecklistSource[],
	self?: string,
	marks?: ReadonlyMap<string, BacklogItemChecklistMark>,
): ChecklistItem[] {
	return items.map((item) => {
		const state: ChecklistItemState = item.state === "done" ? "done" : item.state === "ongoing" ? "running" : "pending";
		const title = item.title.replace(/\s+/g, " ").trim();
		const label = title ? `${item.ref}${SEPARATOR}${title}` : item.ref;
		const mark = marks?.get(item.ref);
		const parts: string[] = [];
		if (state === "running") {
			if (mark?.workers?.length) parts.push(`@${mark.workers[0]}`);
			else if (item.assignee && item.assignee !== self) parts.push(`@${compactOwner(item.assignee)}`);
			if (mark?.steps && mark.steps.total > 0) parts.push(`${mark.steps.done}/${mark.steps.total} steps`);
		} else if (state === "pending" && mark?.blockedBy?.length) {
			parts.push(`after ${mark.blockedBy.join(", ")}`);
		}
		const detail = parts.length > 0 ? parts.join(SEPARATOR) : undefined;
		const startedAt = state === "running" ? clampStartedAt(item.startedAt ?? item.updatedAt) : undefined;
		return {
			id: item.ref,
			label,
			state,
			kind: "step",
			...(detail ? { detail } : {}),
			...(startedAt !== undefined ? { startedAt } : {}),
		};
	});
}

export interface MemberChecklistOptions {
	ended?: boolean;
	outcome?: Member["outcome"];
	headline?: string;
}

function normalizeMemberOptions(endedOrOptions?: Member["outcome"] | MemberChecklistOptions): MemberChecklistOptions {
	if (endedOrOptions === undefined) return {};
	if (typeof endedOrOptions === "string") return { ended: true, outcome: endedOrOptions };
	return endedOrOptions;
}

function memberState(member: Member, options: MemberChecklistOptions): ChecklistItemState {
	const outcome = options.outcome ?? member.outcome;
	if (outcome === "failed") return "failed";
	if (outcome === "stopped") return "stopped";
	if (outcome === "done" || outcome === "partial" || outcome === "blocked") return "done";
	if (options.ended || member.status === "settled") return "done";
	if (member.waiting || member.waitingOn) return "waiting";
	if (member.status === "working") return "running";
	return "waiting";
}

/** Maps a live or finished team descendant into a checklist row. */
export function memberToChecklistItem(
	member: Member,
	endedOrOptions?: Member["outcome"] | MemberChecklistOptions,
): ChecklistItem {
	const options = normalizeMemberOptions(endedOrOptions);
	const state = memberState(member, options);
	const goal = member.goal?.replace(/\s+/g, " ").trim();
	const label = goal ? `${member.id}: ${goal}` : member.id;
	const detail =
		state === "running" || state === "waiting"
			? (member.activity ?? member.waitingOn ?? member.waiting)?.replace(/\s+/g, " ").trim()
			: (options.headline ?? member.headline)?.replace(/\s+/g, " ").trim();
	const startedAt = state === "running" || state === "waiting" ? clampStartedAt(member.joinedAt) : undefined;
	return {
		id: member.id,
		label,
		state,
		kind: "subagent",
		...(detail ? { detail } : {}),
		...(startedAt !== undefined ? { startedAt } : {}),
	};
}

/** Maps an unlisted in-flight/queued/held subagent (`RunningWork`) into a checklist row before its DB row appears. */
export function workRowToChecklistItem(row: WorkRow, now: number): ChecklistItem {
	const clean = row.title?.replace(/\s+/g, " ").trim();
	if (row.mark === "queued") {
		return {
			id: row.id,
			label: clean ? `${row.id}: ${clean}` : row.id,
			state: "pending",
			kind: "subagent",
			detail: "queued",
		};
	}
	if (row.mark === "held") {
		const startedAt = clampStartedAt(now);
		return {
			id: row.id,
			label: clean ? `${row.id}: ${clean}` : row.id,
			state: "waiting",
			kind: "subagent",
			detail: "held",
			...(startedAt !== undefined ? { startedAt } : {}),
		};
	}
	const startedAt = clampStartedAt(now);
	return {
		id: row.id,
		label: row.id,
		state: "running",
		kind: "subagent",
		...(clean ? { detail: clean } : {}),
		...(startedAt !== undefined ? { startedAt } : {}),
	};
}
