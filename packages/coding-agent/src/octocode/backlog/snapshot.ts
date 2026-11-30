import { storedSecret } from "@octocodeai/octocode-common/sanitize";
import { type AgentRun, type ItemUsageFigures, itemMetrics } from "../../../../db/src/api.ts";
import { itemRunsFor } from "./metrics.ts";
import { refuseExportSecrets } from "./export-secrets.ts";
import { IDLE_MS } from "./release.ts";
import { queuedItems } from "../shared/queued-items.ts";
import { refText } from "./row.ts";
import { BacklogError, type BacklogStore, type Item, priorityName } from "./store.ts";

import { type BacklogTask, isOpenTask } from "@octocodeai/octocode-contracts/backlogs";
import type {
	ItemRun,
	ItemSpend,
	Snapshot,
	SnapshotItem,
	SnapshotItemMetrics,
} from "@octocodeai/octocode-contracts/snapshot";
import { STATES } from "@octocodeai/octocode-contracts/snapshot";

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

function snapshotItem(
	store: BacklogStore,
	item: Item,
	self: string | undefined,
	tasks: readonly BacklogTask[],
	workers: readonly string[] | undefined,
	metrics: SnapshotItemMetrics | undefined,
): SnapshotItem {
	const steps = tasks.filter((task) => task.state !== "dropped");
	return {
		...(workers?.length ? { workers: [...workers] } : {}),
		...(metrics ? { metrics } : {}),
		tasks: [...tasks],
		...(steps.length
			? { progress: { done: steps.filter((task) => task.state === "done").length, total: steps.length } }
			: {}),
		...(item.size ? { size: item.size } : {}),
		...(item.review ? { review: item.review } : {}),
		...(item.type === "epic" ? { epicState: store.epicState(item) } : {}),
		ref: item.ref,
		comments: store.comments(item.ref),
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
					assigneeLive: item.assignee === self || store.liveHolder(item.assignee) !== undefined,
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
		derived: store.derived(item).map((child) => child.ref),
		// A negative limit is no limit: the page keeps every note in full.
		notes: store.notes(item, -1),
	};
}

/**
 * Refuses a snapshot with a credential-looking string in any of its text: what both exports carry
 * (`refuseExportSecrets`), plus the page's comments and tasks. Audit rows are not part of it: the page loads an item's
 * history from the audit route when its panel opens, so a large backlog's board stays small enough to send.
 */
function refuseSecrets(snapshot: Snapshot): void {
	refuseExportSecrets(snapshot.repo, snapshot.items, "/backlog html", (item) => ({
		comments: item.comments,
	}));
	for (const task of [...snapshot.items.flatMap((item) => item.tasks ?? []), ...(snapshot.sessionTasks ?? [])]) {
		const hit = storedSecret({ goal: task.goal, reason: task.reason, result: task.result });
		if (hit) throw new BacklogError(`Not written: the ${hit.name} of ${task.ref} ${hit.problem.replace(/^it /, "")}.`);
	}
}

/** The closed session tasks the page lists (the newest); open ones always show, and older closed ones are history. */
const CLOSED_SESSION_TASKS_SHOWN = 20;

/** Every item of the store, in board order, with its notes and derivation links; throws when any text looks like a secret. */
export function backlogSnapshot(store: BacklogStore, repo: string, now: number, self?: string): Snapshot {
	const tasks = store.tasks.list();
	const byItem = new Map<string, BacklogTask[]>();
	const session: BacklogTask[] = [];
	for (const task of tasks) {
		if (task.owner.kind === "session") session.push(task);
		else byItem.set(task.owner.ref, [...(byItem.get(task.owner.ref) ?? []), task]);
	}
	const recentClosed = new Set(
		session
			.filter((task) => !isOpenTask(task.state))
			.sort((a, b) => b.updatedAt - a.updatedAt)
			.slice(0, CLOSED_SESSION_TASKS_SHOWN),
	);
	const items = store.list().items;
	const marks = store.marks(items, self);
	const metrics = loadSnapshotMetrics(store, items);
	const snapshot: Snapshot = {
		repo,
		workspaceId: store.repo,
		generatedAt: now,
		states: STATES,
		idleMs: IDLE_MS,
		items: items.map((item) =>
			snapshotItem(store, item, self, byItem.get(item.ref) ?? [], marks.get(item.ref)?.workers, metrics.get(item.ref)),
		),
		sessionTasks: session.filter((task) => isOpenTask(task.state) || recentClosed.has(task)),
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
	refuseSecrets(snapshot);
	return snapshot;
}
