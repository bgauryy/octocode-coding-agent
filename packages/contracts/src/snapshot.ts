import type {
	ItemType,
	BacklogRef,
	WorkLink,
	Completion,
	BacklogTask,
	Closed,
	ItemReview,
	ItemSize,
} from "./backlogs.ts";
export const STATES = ["backlog", "todo", "ongoing", "done"] as const;
export type State = (typeof STATES)[number];
/** What a list may filter by: the states, and `closed` (items closed without being done; every one is `done` underneath). */
export const LIST_STATES = [...STATES, "closed"] as const;
export type ListState = (typeof LIST_STATES)[number];

/**
 * What an epic shows, from its children's states: no children keeps `stored`; all done is done; any ongoing is ongoing;
 * any todo is todo; otherwise (children still in the backlog, or backlog and done mixed) backlog. The stored state is
 * only set when the epic is closed with its summary.
 */
export function deriveEpicState(stored: State, children: readonly State[]): State {
	if (!children.length) return stored;
	if (children.every((state) => state === "done")) return "done";
	if (children.includes("ongoing")) return "ongoing";
	return children.includes("todo") ? "todo" : "backlog";
}
export type NoteKind = "note" | "change";
export interface Note {
	at: number;
	author: string;
	kind: NoteKind;
	text: string;
}
export interface BacklogComment {
	id: number;
	backlogId: string;
	at: number;
	author: string;
	text: string;
}
export interface BacklogAudit {
	id: number;
	backlogId: string;
	at: number;
	actor: { id: string; kind?: string; surface?: string };
	action: string;
	entity: string;
	before: unknown;
	after: unknown;
}

/** Spend booked to an item, a task or a session: fresh tokens (input, output, cache writes), cache reads, cost, active time. */
export interface ItemSpend {
	requests: number;
	fresh: number;
	cached: number;
	cost: number;
	/** Some requests came from a model without pricing: their tokens cost $0 here. */
	unpriced: boolean;
	/** Estimated working time: each request adds the gap since its session's previous one, capped. */
	activeMs: number;
}

/** One span of an item's life: a state under one holder, until `toAt` (absent: still in it). */
export interface ItemStateSpan {
	state: string;
	assignee?: string;
	fromAt: number;
	toAt?: number;
}

/** An agent run that worked on an item; an open run's figures are its live counters (`live`). */
export interface ItemRun {
	agentId: string;
	profile?: string;
	startedAt: number;
	endedAt?: number;
	endReason?: string;
	outcome?: string;
	fresh: number;
	cost: number;
	unpriced: boolean;
	live?: true;
}

/** What an item cost and how long it took; absent fields had nothing recorded. */
export interface SnapshotItemMetrics {
	/** Requests booked to the item (exact). */
	spend?: ItemSpend;
	/** Unattributed spend of sessions that held the item: an upper bound shared with the other items they held. */
	shared?: number;
	/** When the item entered its current state. */
	since?: number;
	/** Its state spans, oldest first. */
	spans: ItemStateSpan[];
	/** Spend per task ref (`T12`) and per session id. */
	byTask?: Record<string, ItemSpend>;
	bySession?: Record<string, ItemSpend>;
	/** Runs that worked on it, newest first. */
	runs?: ItemRun[];
}

export interface SnapshotItem {
	comments?: BacklogComment[];
	type?: ItemType;
	parentId?: string;
	dependsOn?: BacklogRef[];
	links?: WorkLink[];
	completions?: Completion[];
	/** The item's tasks in position order. */
	tasks?: BacklogTask[];
	/** Its steps done of those not dropped, when it has any. */
	progress?: { done: number; total: number };
	/** `quick` for a small item; absent for a standard one. */
	size?: ItemSize;
	/** Its QA review: running (`startedAt`), rounds and last verdict of the current claim; absent before any. */
	review?: ItemReview;
	/** Time and spend; absent where the store records none. */
	metrics?: SnapshotItemMetrics;
	/** What an epic shows, derived from its children (`deriveEpicState`); absent for other types. */
	epicState?: State;
	children?: string[];
	blockedBy?: string[];
	/** The name of the background agent queued to start this item once its prerequisites are done; absent when none waits. */
	queuedBy?: string;
	needsReview?: boolean;
	ref: string;
	title: string;
	goal: string;
	body: string;
	paths: string[];
	why: string;
	evidence: string[];
	plan: string;
	state: State;
	priority: string;
	/** Manual position in its column (ascending); absent until the item is first ordered by hand. */
	rank?: number;
	tags: string[];
	assignee?: string;
	/** Whether the assignee is a running session at snapshot time (the writer's own session counts). */
	assigneeLive?: boolean;
	/** Subagents the assignee started that work on this item now (their agent ids). */
	workers?: string[];
	createdBy: string;
	sourceSession?: string;
	createdAt: number;
	updatedAt: number;
	startedAt?: number;
	doneAt?: number;
	/** Set when the item was closed instead of completed (it reads as done: it has no completion). */
	closed?: Closed;
	version: number;
	/** The ref of the item this one came from. */
	from?: string;
	/** The refs of the items that came from this one. */
	derived: string[];
	/** Every note and change, oldest first. */
	notes: Note[];
}

/** The whole backlog of one repository as the HTML page embeds it: every item in every state, with every note. */
export interface Snapshot {
	repo: string;
	/**
	 * The workspace catalog id the board belongs to (`/w/<id>/`, `/r/<id>/api`). Every host sets it; a page drops a
	 * snapshot whose id is not its own scope's. Every board the host builds sets it; optional for hand-built snapshots.
	 */
	workspaceId?: string;
	generatedAt: number;
	states: readonly State[];
	idleMs: number;
	items: SnapshotItem[];
	/** Tasks that belong to a session and no item, by session then position. */
	sessionTasks?: BacklogTask[];
}
