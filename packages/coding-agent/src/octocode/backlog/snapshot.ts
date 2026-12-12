import { sha256Hasher } from "@octocodeai/octocode-common/atomic-file";
import { createHash } from "node:crypto";
import { storedSecret } from "@octocodeai/octocode-common/sanitize";
import { type AgentRun, backlog, type ItemUsageFigures, itemMetrics } from "../../../../db/src/api.ts";
import { openWorkers } from "./marks.ts";
import { itemRunsFor } from "./metrics.ts";
import { refuseExportSecrets } from "./export-secrets.ts";
import { IDLE_MS } from "./release.ts";
import { queuedItems } from "../shared/queued-items.ts";
import { refText } from "./row.ts";
import { BacklogError, type BacklogStore, type Item, priorityName } from "./store.ts";

import { type BacklogTask, isOpenTask, taskProgressState } from "@octocodeai/octocode-contracts/backlogs";
import type {
	BacklogComment,
	ItemRun,
	ItemSpend,
	Note,
	NoteKind,
	Snapshot,
	SnapshotItem,
	SnapshotItemMetrics,
	State,
} from "@octocodeai/octocode-contracts/snapshot";
import { deriveEpicState, STATES } from "@octocodeai/octocode-contracts/snapshot";

const spendOf = (figures: ItemUsageFigures): ItemSpend => ({
	requests: figures.requests,
	fresh: figures.input + figures.output + figures.cacheWrite,
	cached: figures.cacheRead,
	cost: figures.cost,
	unpriced: figures.unpriced > 0,
	activeMs: figures.activeMs,
});

const runOf = (run: AgentRun): ItemRun => ({
	agentId: run.agentId,
	...(run.profile ? { profile: run.profile } : {}),
	startedAt: run.startedAt,
	...(run.endedAt === undefined ? {} : { endedAt: run.endedAt }),
	...(run.endReason ? { endReason: run.endReason } : {}),
	...(run.outcome ? { outcome: run.outcome } : {}),
	fresh: run.input + run.output + run.cacheWrite,
	cost: run.cost,
	unpriced: run.unpriced,
	...(run.live ? { live: true as const } : {}),
});

const byKey = <K>(figures: ReadonlyMap<K, ItemUsageFigures>, key: (from: K) => string) =>
	figures.size ? Object.fromEntries([...figures].map(([from, value]) => [key(from), spendOf(value)])) : undefined;

/** Every item's time and spend: one statement each for totals, shared spend, spans, splits and runs. */
function loadSnapshotMetrics(store: BacklogStore, items: readonly Item[]): Map<string, SnapshotItemMetrics> {
	const { db } = store.agent;
	const seqs = items.map((item) => item.seq);
	const totals = itemMetrics.totals(db, store.repo, seqs);
	const shared = itemMetrics.shared(db, store.repo, seqs);
	const since = itemMetrics.currentSince(
		db,
		items.map((item) => item.rowId),
	);
	const spent = items.filter((item) => totals.has(item.seq)).map((item) => item.seq);
	const sessions = itemMetrics.bySessionFor(db, store.repo, spent);
	const tasks = itemMetrics.byTaskFor(db, store.repo, spent);
	const spans = itemMetrics.spansFor(
		db,
		items.map((item) => item.rowId),
	);
	const runsOf = itemRunsFor(store, items, sessions);
	const result = new Map<string, SnapshotItemMetrics>();
	for (const item of items) {
		const spend = totals.get(item.seq);
		const bySession = sessions.get(item.seq) ?? new Map<string, ItemUsageFigures>();
		const byTask = spend ? byKey(tasks.get(item.seq) ?? new Map(), (seq) => `T${seq}`) : undefined;
		const runs = (runsOf.get(item.seq) ?? []).map(runOf);
		const metrics: SnapshotItemMetrics = {
			...(spend ? { spend: spendOf(spend) } : {}),
			...(shared.has(item.seq) ? { shared: shared.get(item.seq) } : {}),
			...(since.has(item.rowId) ? { since: since.get(item.rowId) } : {}),
			spans: (spans.get(item.rowId) ?? []).map((span) => ({
				state: span.state,
				...(span.assignee ? { assignee: span.assignee } : {}),
				fromAt: span.fromAt,
				...(span.toAt === undefined ? {} : { toAt: span.toAt }),
			})),
			...(byTask ? { byTask } : {}),
			...(bySession.size ? { bySession: byKey(bySession, (id) => id) } : {}),
			...(runs.length ? { runs } : {}),
		};
		if (metrics.spend || metrics.shared || metrics.spans.length || metrics.runs) result.set(item.ref, metrics);
	}
	return result;
}

interface SnapshotItemRelations {
	epicState?: State;
	comments: BacklogComment[];
	derived: string[];
	notes: Note[];
	assigneeLive?: boolean;
	tasks: readonly BacklogTask[];
	workers?: readonly string[];
	metrics?: SnapshotItemMetrics;
}

function snapshotItem(item: Item, relations: SnapshotItemRelations): SnapshotItem {
	const { tasks, workers, metrics } = relations;
	const steps = tasks.filter((task) => task.state !== "dropped");
	return {
		...(workers?.length ? { workers: [...workers] } : {}),
		...(metrics ? { metrics } : {}),
		tasks: [...tasks],
		...(steps.length
			? { progress: { done: steps.filter((task) => taskProgressState(task) === "done").length, total: steps.length } }
			: {}),
		...(item.size ? { size: item.size } : {}),
		...(item.review ? { review: item.review } : {}),
		...(relations.epicState ? { epicState: relations.epicState } : {}),
		ref: item.ref,
		comments: relations.comments,
		type: item.type,
		parentId: item.parentId,
		dependsOn: item.dependsOn,
		links: item.links,
		completions: item.completions,
		title: item.title,
		goal: item.goal,
		body: item.body,
		paths: item.paths,
		why: item.why,
		evidence: item.evidence,
		plan: item.plan,
		state: item.state,
		priority: priorityName(item.priority),
		...(item.rank === undefined ? {} : { rank: item.rank }),
		tags: item.tags,
		...(item.assignee
			? {
					assignee: item.assignee,
					assigneeLive: Boolean(relations.assigneeLive),
				}
			: {}),
		createdBy: item.createdBy,
		...(item.sourceSession ? { sourceSession: item.sourceSession } : {}),
		createdAt: item.createdAt,
		updatedAt: item.updatedAt,
		...(item.startedAt ? { startedAt: item.startedAt } : {}),
		...(item.doneAt ? { doneAt: item.doneAt } : {}),
		...(item.closed ? { closed: item.closed } : {}),
		version: item.version,
		...(item.from === undefined ? {} : { from: refText(item.from) }),
		derived: relations.derived,
		notes: relations.notes,
	};
}

const CLEAN_SECRET_MEMO_MAX = 4_096;
const cleanItems = new Map<string, string>();
const cleanTasks = new Map<string, string>();

function rememberClean(cache: Map<string, string>, key: string, fingerprint: string): void {
	cache.delete(key);
	cache.set(key, fingerprint);
	if (cache.size > CLEAN_SECRET_MEMO_MAX) cache.delete(cache.keys().next().value!);
}

function itemFingerprint(rowId: number, item: SnapshotItem): string {
	const hash = createHash("sha1");
	const put = (value: string | undefined) => {
		hash.update(value ?? "");
		hash.update("\0");
	};
	hash.update(`${rowId}:${item.version}:${item.updatedAt}:${item.notes.length}:${item.comments?.length ?? 0}\0`);
	for (const value of [
		item.ref,
		item.title,
		item.goal,
		item.body,
		item.why,
		item.plan,
		item.assignee,
		item.createdBy,
		item.sourceSession,
	])
		put(value);
	for (const list of [item.paths ?? [], item.evidence ?? [], item.tags]) {
		for (const entry of list) put(entry);
		hash.update("\x01");
	}
	for (const note of item.notes) {
		put(note.author);
		put(note.text);
	}
	hash.update("\x01");
	for (const comment of item.comments ?? []) {
		hash.update(`${comment.id}:${comment.at}:`);
		put(comment.author);
		put(comment.text);
	}
	hash.update("\x01");
	if (item.links?.length) put(JSON.stringify(item.links));
	if (item.completions?.length) put(JSON.stringify(item.completions));
	return hash.digest("base64");
}

/**
 * Refuses a snapshot with a credential-looking string in any of its text: what both exports carry
 * (`refuseExportSecrets`), plus the page's comments and tasks. Unchanged items and tasks skip regex scanning via a
 * bounded content-fingerprint memo. Audit rows are loaded separately when an item's panel opens.
 */
function refuseSecrets(file: string, rowIds: ReadonlyMap<string, number>, snapshot: Snapshot): void {
	const uncached: Array<{ slot: string; fingerprint: string; item: SnapshotItem }> = [];
	for (const item of snapshot.items) {
		const rowId = rowIds.get(item.ref) ?? 0;
		const slot = `${file}\0${rowId}`;
		const fingerprint = itemFingerprint(rowId, item);
		if (cleanItems.get(slot) !== fingerprint) uncached.push({ slot, fingerprint, item });
	}
	refuseExportSecrets(
		snapshot.repo,
		uncached.map((entry) => entry.item),
		"/backlog html",
		(item) => ({ comments: item.comments }),
	);
	for (const { slot, fingerprint } of uncached) rememberClean(cleanItems, slot, fingerprint);
	for (const task of [...snapshot.items.flatMap((item) => item.tasks ?? []), ...(snapshot.sessionTasks ?? [])]) {
		const slot = `${file}\0${task.ref}`;
		const fields = {
			goal: task.goal,
			reason: task.reason,
			result: task.result,
			callbacks:
				task.callbacks &&
				[...task.callbacks.before, ...task.callbacks.after].flatMap((entry) => [
					entry.prompt,
					entry.completed?.result ?? "",
					entry.completed?.by ?? "",
				]),
		};
		const fingerprint = sha256Hasher().update(JSON.stringify(fields)).digest("base64");
		if (cleanTasks.get(slot) === fingerprint) continue;
		const hit = storedSecret(fields);
		if (hit) throw new BacklogError(`Not written: the ${hit.name} of ${task.ref} ${hit.problem.replace(/^it /, "")}.`);
		rememberClean(cleanTasks, slot, fingerprint);
	}
}

/** The closed session tasks the page lists (the newest); open ones always show, and older closed ones are history. */
const CLOSED_SESSION_TASKS_SHOWN = 20;

/** Every item of the store, in board order, with its notes and derivation links; throws when any text looks like a secret. */
export function backlogSnapshot(store: BacklogStore, repo: string, now: number, self?: string): Snapshot {
	const { db, file } = store.agent;
	const tasks = store.tasks.list();
	const byItem = Map.groupBy(tasks, (task) => (task.owner.kind === "item" ? task.owner.ref : undefined));
	const session = byItem.get(undefined) ?? [];
	const recentClosed = new Set(
		session
			.filter((task) => !isOpenTask(taskProgressState(task)))
			.sort((a, b) => b.updatedAt - a.updatedAt)
			.slice(0, CLOSED_SESSION_TASKS_SHOWN),
	);
	const items = store.list().items;
	const workers = openWorkers(db, store.repo, items);
	const metrics = loadSnapshotMetrics(store, items);
	const commentsByRow = backlog.commentsForRepo(db, store.repo);
	const notesByRow = backlog.notesForRepo(db, store.repo);
	const derivedByRow = backlog.derivedSeqsForRepo(db, store.repo);
	const childStates = items.some((item) => item.type === "epic")
		? backlog.childStatesForRepo(db, store.repo)
		: new Map<number, string[]>();
	const liveAssignees = store.liveHolders(
		items.flatMap((item) => (item.assignee && item.assignee !== self ? [item.assignee] : [])),
		true,
	);
	const rowIds = new Map<string, number>();
	const snapshot: Snapshot = {
		repo,
		workspaceId: store.repo,
		generatedAt: now,
		states: STATES,
		idleMs: IDLE_MS,
		items: items.map((item) => {
			rowIds.set(item.ref, item.rowId);
			return snapshotItem(item, {
				...(item.type === "epic"
					? { epicState: deriveEpicState(item.state, (childStates.get(item.rowId) ?? []) as State[]) }
					: {}),
				comments: (commentsByRow.get(item.rowId) ?? []).map((row) => ({ ...row, backlogId: item.ref })),
				derived: (derivedByRow.get(item.rowId) ?? []).map(refText),
				notes: (notesByRow.get(item.rowId) ?? []).map((row) => ({
					at: row.at,
					author: row.author,
					kind: row.kind as NoteKind,
					text: row.text,
				})),
				...(item.assignee ? { assigneeLive: item.assignee === self || liveAssignees.has(item.assignee) } : {}),
				tasks: byItem.get(item.ref) ?? [],
				workers: workers.get(item.seq),
				metrics: metrics.get(item.ref),
			});
		}),
		sessionTasks: session.filter((task) => isOpenTask(taskProgressState(task)) || recentClosed.has(task)),
	};
	const byRef = new Map(snapshot.items.map((item) => [item.ref, item]));
	const childrenOf = new Map<string, SnapshotItem[]>();
	for (const item of snapshot.items)
		if (item.parentId)
			(childrenOf.get(item.parentId) ?? childrenOf.set(item.parentId, []).get(item.parentId)!).push(item);
	const queued = queuedItems();
	for (const item of snapshot.items) {
		const by = item.state === "done" ? undefined : queued.get(item.ref);
		if (by) item.queuedBy = by;
		item.children = (childrenOf.get(item.ref) ?? []).map((child) => child.ref);
		item.blockedBy = (item.dependsOn ?? []).filter((ref) => byRef.get(ref.id)?.state !== "done").map((ref) => ref.id);
		const openDescendant = (parent: string, seen = new Set<string>()): boolean => {
			if (seen.has(parent)) return false;
			seen.add(parent);
			return (childrenOf.get(parent) ?? []).some((child) => child.state !== "done" || openDescendant(child.ref, seen));
		};
		item.needsReview = item.state === "done" && !item.closed && (item.blockedBy.length > 0 || openDescendant(item.ref));
	}
	refuseSecrets(file, rowIds, snapshot);
	return snapshot;
}
