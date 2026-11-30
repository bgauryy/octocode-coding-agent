import type { TaskTally } from "@octocodeai/octocode-contracts/backlogs";
import {
	type AgentRun,
	agentRuns,
	type ItemUsageFigures,
	itemMetrics,
	type StateSpan,
} from "../../../../db/src/api.ts";
import type { BacklogStore, Item } from "./store.ts";

/**
 * What an item cost and how long it took: the requests booked to it (`usage`, exact), the unattributed spend of sessions
 * that held it (`shared`, an upper bound, never split), its state spans, its step tally and the per-task and per-session
 * splits the detail lists.
 */
export interface ItemMetrics {
	usage?: ItemUsageFigures;
	shared?: number;
	spans: StateSpan[];
	tally?: TaskTally;
	byTask: ReadonlyMap<number, ItemUsageFigures>;
	bySession: ReadonlyMap<string, ItemUsageFigures>;
}

/** One board line's figures: steps, spend and when the item entered its state. */
export interface LineMetrics {
	tally?: TaskTally;
	cost?: number;
	unpriced?: boolean;
	shared?: number;
	since?: number;
}

/** The QA marker the core lane adds to an item (`qa_started_at`); undefined while absent. */
export const qaStartedAt = (item: Item): number | undefined => {
	const value = (item as Item & { qaStartedAt?: unknown }).qaStartedAt;
	return typeof value === "number" ? value : undefined;
};

function loadItemMetrics(store: BacklogStore, item: Item): ItemMetrics {
	const { db } = store.agent;
	const usage = itemMetrics.totals(db, store.repo, [item.seq]).get(item.seq);
	const shared = itemMetrics.shared(db, store.repo, [item.seq]).get(item.seq);
	const tally = store.tasks.counts().items[item.ref];
	return {
		...(usage ? { usage } : {}),
		...(shared ? { shared } : {}),
		spans: itemMetrics.spans(db, item.rowId),
		...(tally ? { tally } : {}),
		byTask: itemMetrics.byTask(db, store.repo, item.seq),
		bySession: itemMetrics.bySession(db, store.repo, item.seq),
	};
}

/**
 * The runs that worked on `item`, newest first: those started for it and those of sessions that booked requests to it
 * (a child handed the item later). Open runs carry their live usage.
 */
function itemRuns(store: BacklogStore, item: Item, metrics?: Pick<ItemMetrics, "bySession">): AgentRun[] {
	const started = store.runs(item);
	const known = new Set(started.map((run) => run.runId));
	const sessions = [...(metrics?.bySession.keys() ?? [])];
	const others = agentRuns
		.forSessions(store.agent.db, store.repo, sessions)
		.filter((run) => run.kind === "child" && !known.has(run.runId));
	return [...started, ...others].sort((a, b) => b.startedAt - a.startedAt);
}

/**
 * `itemRuns` for many items in two statements: the runs started for each of `items` and one read of the runs of every
 * session in `bySession` (item number → that item's per-session spend), split back per item. Items without runs are absent.
 */
export function itemRunsFor(
	store: BacklogStore,
	items: readonly Item[],
	bySession: ReadonlyMap<number, ReadonlyMap<string, ItemUsageFigures>>,
): Map<number, AgentRun[]> {
	const { db } = store.agent;
	const started = agentRuns.forItems(
		db,
		store.repo,
		items.map((item) => item.seq),
	);
	const sessions = new Set([...bySession.values()].flatMap((figures) => [...figures.keys()]));
	const booked = new Map<string, AgentRun[]>();
	for (const run of agentRuns.forSessions(db, store.repo, [...sessions]))
		if (run.kind === "child" && run.sessionId)
			(booked.get(run.sessionId) ?? booked.set(run.sessionId, []).get(run.sessionId)!).push(run);
	const result = new Map<number, AgentRun[]>();
	for (const item of items) {
		const own = started.get(item.seq) ?? [];
		const known = new Set(own.map((run) => run.runId));
		const others = [...(bySession.get(item.seq)?.keys() ?? [])]
			.flatMap((session) => booked.get(session) ?? [])
			.filter((run) => !known.has(run.runId));
		const runs = [...own, ...others].sort((a, b) => b.startedAt - a.startedAt);
		if (runs.length) result.set(item.seq, runs);
	}
	return result;
}

/** The detail's `metrics` and `runs` options for `item` (`itemDetail`). */
export function detailMetrics(store: BacklogStore, item: Item): { metrics: ItemMetrics; runs: AgentRun[] } {
	const metrics = loadItemMetrics(store, item);
	return { metrics, runs: itemRuns(store, item, metrics) };
}

/** Every listed item's line figures, by ref, in a few statements. */
export function loadLineMetrics(store: BacklogStore, items: readonly Item[]): Map<string, LineMetrics> {
	const { db } = store.agent;
	const seqs = items.map((item) => item.seq);
	const usage = itemMetrics.totals(db, store.repo, seqs);
	const shared = itemMetrics.shared(db, store.repo, seqs);
	const since = itemMetrics.currentSince(
		db,
		items.map((item) => item.rowId),
	);
	const tallies = store.tasks.counts().items;
	return new Map(
		items.map((item) => {
			const spent = usage.get(item.seq);
			const line: LineMetrics = {
				...(tallies[item.ref] ? { tally: tallies[item.ref] } : {}),
				...(spent ? { cost: spent.cost, unpriced: spent.unpriced > 0 } : {}),
				...(shared.has(item.seq) ? { shared: shared.get(item.seq) } : {}),
				...(since.has(item.rowId) ? { since: since.get(item.rowId) } : {}),
			};
			return [item.ref, line];
		}),
	);
}
