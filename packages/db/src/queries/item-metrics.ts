import type { DatabaseSync } from "node:sqlite";
import { num, type Row } from "../rows.ts";
import { ITEM_USAGE_SCHEMA, STATE_SPANS_TABLE, STATE_SPANS_TRIGGERS } from "../schema-item-metrics.ts";
import { PURGEABLE_RUNS } from "./agent-runs.ts";
import { inTransaction } from "./transaction.ts";

/** How a request was booked to an item (`schema-item-metrics.ts`). */
export type UsageBasis = "task" | "child" | "held" | "run" | "unattributed";

/** The figures a row adds up; `unpriced` counts requests to a model without pricing (their tokens cost $0 here). */
export interface ItemUsageFigures {
	requests: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	unpriced: number;
	/** Estimated working time: each request adds the gap since the session's previous one, capped. */
	activeMs: number;
}

/** One request's or one batch's spend under its key. `itemSeq` 0 is unattributed: `held` lists the refs held then. */
export interface ItemUsageRow extends ItemUsageFigures {
	workspaceId: string;
	itemSeq: number;
	taskSeq: number;
	sessionId: string;
	agentId?: string | undefined;
	basis: UsageBasis;
	held: string;
	firstAt: number;
	lastAt: number;
}

/** One span of an item's life: a state under one holder, from `fromAt` until `toAt` (undefined: still in it). */
export interface StateSpan {
	state: string;
	assignee: string | undefined;
	fromAt: number;
	toAt: number | undefined;
}

const ensured = new WeakSet<DatabaseSync>();

const exists = (db: DatabaseSync, type: string, name: string) =>
	db.prepare("SELECT 1 FROM sqlite_schema WHERE type = ? AND name = ?").get(type, name) !== undefined;

const ready = (db: DatabaseSync): boolean =>
	exists(db, "table", "item_usage") &&
	exists(db, "table", "backlog_state_spans") &&
	exists(db, "trigger", "backlog_state_spans_insert") &&
	exists(db, "trigger", "backlog_state_spans_update");

/**
 * Reads never create tables: a read must not take the write lock another writer may hold. Until a writer has created
 * them, there is nothing to read.
 */
function readable(db: DatabaseSync): boolean {
	if (ensured.has(db)) return true;
	if (!ready(db)) return false;
	ensured.add(db);
	return true;
}

/**
 * Creates the tables and the span triggers once per connection. The first creation of `backlog_state_spans` fills it
 * from the audit rows still in the file (older ones went to the archive), so items keep their recent history.
 */
export function ensure(db: DatabaseSync): void {
	if (ensured.has(db)) return;
	if (!ready(db))
		inTransaction(db, () => {
			const fresh = !exists(db, "table", "backlog_state_spans");
			db.exec(ITEM_USAGE_SCHEMA);
			db.exec(STATE_SPANS_TABLE);
			if (fresh) backfillSpans(db);
			db.exec(STATE_SPANS_TRIGGERS);
		});
	ensured.add(db);
}

interface Point {
	at: number;
	state: string;
	assignee: string | undefined;
}

const parsed = (value: unknown): Row | undefined => {
	if (typeof value !== "string") return undefined;
	const row = JSON.parse(value) as unknown;
	return row && typeof row === "object" ? (row as Row) : undefined;
};
const pointOf = (row: Row, at: number): Point => ({
	at,
	state: String(row.state),
	assignee: typeof row.assignee === "string" ? row.assignee : undefined,
});

/** Spans of every item from its audit rows; an item without any gets one open span of its state since its last update. */
function backfillSpans(db: DatabaseSync): void {
	const items = db.prepare("SELECT id, workspace_id, seq, state, assignee, created_at, updated_at FROM backlog").all();
	const audits = db.prepare(
		"SELECT action, before_value, after_value FROM backlog_audits WHERE workspace_id = ? AND backlog_id = ? AND entity = 'backlog' AND action IN ('insert','update') ORDER BY id",
	);
	const insert = db.prepare(
		"INSERT INTO backlog_state_spans(item_id, state, assignee, from_at, to_at) VALUES (?, ?, ?, ?, ?)",
	);
	for (const item of items) {
		const points: Point[] = [];
		for (const audit of audits.all(String(item.workspace_id), `B${num(item.seq)}`)) {
			const before = parsed(audit.before_value);
			const after = parsed(audit.after_value);
			if (!after) continue;
			if (audit.action === "insert") {
				points.push(pointOf(after, num(after.created_at)));
				continue;
			}
			if (!before || (before.state === after.state && before.assignee === after.assignee)) continue;
			if (points.length === 0) points.push(pointOf(before, num(before.updated_at) || num(item.created_at)));
			points.push(pointOf(after, num(after.updated_at)));
		}
		if (points.length === 0) points.push(pointOf(item, num(item.updated_at)));
		points.forEach((point, index) =>
			insert.run(num(item.id), point.state, point.assignee ?? null, point.at, points[index + 1]?.at ?? null),
		);
	}
}

const ADD = `INSERT INTO item_usage
	(workspace_id, item_seq, task_seq, session_id, basis, held, agent_id, requests, input, output, cache_read, cache_write, cost, unpriced, active_ms, first_at, last_at)
	VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	ON CONFLICT(workspace_id, item_seq, task_seq, session_id, basis, held) DO UPDATE SET
		agent_id = COALESCE(excluded.agent_id, agent_id), requests = requests + excluded.requests, input = input + excluded.input,
		output = output + excluded.output, cache_read = cache_read + excluded.cache_read,
		cache_write = cache_write + excluded.cache_write, cost = cost + excluded.cost, unpriced = unpriced + excluded.unpriced,
		active_ms = active_ms + excluded.active_ms, first_at = MIN(first_at, excluded.first_at), last_at = MAX(last_at, excluded.last_at)`;

/** Adds each row to its key's row, creating it on the first request, in the caller's transaction. */
export function add(db: DatabaseSync, rows: readonly ItemUsageRow[]): void {
	ensure(db);
	const statement = db.prepare(ADD);
	for (const row of rows)
		statement.run(
			row.workspaceId,
			row.itemSeq,
			row.taskSeq,
			row.sessionId,
			row.basis,
			row.held,
			row.agentId ?? null,
			row.requests,
			row.input,
			row.output,
			row.cacheRead,
			row.cacheWrite,
			row.cost,
			row.unpriced,
			row.activeMs,
			row.firstAt,
			row.lastAt,
		);
}

const FIGURES = `SUM(requests) AS requests, SUM(input) AS input, SUM(output) AS output, SUM(cache_read) AS cacheRead,
	SUM(cache_write) AS cacheWrite, SUM(cost) AS cost, SUM(unpriced) AS unpriced, SUM(active_ms) AS activeMs`;

const figures = (row: Row): ItemUsageFigures => ({
	requests: num(row.requests),
	input: num(row.input),
	output: num(row.output),
	cacheRead: num(row.cacheRead),
	cacheWrite: num(row.cacheWrite),
	cost: num(row.cost),
	unpriced: num(row.unpriced),
	activeMs: num(row.activeMs),
});

const seqList = (seqs: readonly number[]) => `(${seqs.map(() => "?").join(", ")})`;

/** What a list of items cost: exact sums of the requests booked to each, by item number. */
export function totals(db: DatabaseSync, workspaceId: string, seqs: readonly number[]): Map<number, ItemUsageFigures> {
	if (seqs.length === 0 || !readable(db)) return new Map();
	const rows = db
		.prepare(
			`SELECT item_seq, ${FIGURES} FROM item_usage WHERE workspace_id = ? AND item_seq IN ${seqList(seqs)} GROUP BY item_seq`,
		)
		.all(workspaceId, ...seqs);
	return new Map(rows.map((row) => [num(row.item_seq), figures(row)]));
}

/**
 * The unattributed spend of sessions that held each item at the time: an upper bound of its share (the true share lies
 * between 0 and this sum), never split. By item number.
 */
export function shared(db: DatabaseSync, workspaceId: string, seqs: readonly number[]): Map<number, number> {
	if (!readable(db)) return new Map();
	const result = new Map<number, number>();
	const statement = db.prepare(
		"SELECT SUM(cost) AS cost FROM item_usage WHERE workspace_id = ? AND item_seq = 0 AND instr(',' || held || ',', ?) > 0",
	);
	for (const seq of seqs) {
		const cost = num(statement.get(workspaceId, `,B${seq},`)?.cost);
		if (cost > 0) result.set(seq, cost);
	}
	return result;
}

/** An item's spend by task number (0: booked to the item with no task). */
export function byTask(db: DatabaseSync, workspaceId: string, seq: number): Map<number, ItemUsageFigures> {
	if (!readable(db)) return new Map();
	const rows = db
		.prepare(`SELECT task_seq, ${FIGURES} FROM item_usage WHERE workspace_id = ? AND item_seq = ? GROUP BY task_seq`)
		.all(workspaceId, seq);
	return new Map(rows.map((row) => [num(row.task_seq), figures(row)]));
}

/** An item's spend by the session that made the requests: what each run spent on it. */
export function bySession(db: DatabaseSync, workspaceId: string, seq: number): Map<string, ItemUsageFigures> {
	if (!readable(db)) return new Map();
	const rows = db
		.prepare(
			`SELECT session_id, ${FIGURES} FROM item_usage WHERE workspace_id = ? AND item_seq = ? GROUP BY session_id`,
		)
		.all(workspaceId, seq);
	return new Map(rows.map((row) => [String(row.session_id), figures(row)]));
}

const jsonList = (values: readonly (number | string)[]) => JSON.stringify(values);

/** `byTask` for many items in one statement: item number → task number → spend; items with no spend are absent. */
export function byTaskFor(
	db: DatabaseSync,
	workspaceId: string,
	seqs: readonly number[],
): Map<number, Map<number, ItemUsageFigures>> {
	const result = new Map<number, Map<number, ItemUsageFigures>>();
	if (seqs.length === 0 || !readable(db)) return result;
	const rows = db
		.prepare(
			`SELECT item_seq, task_seq, ${FIGURES} FROM item_usage WHERE workspace_id = ? AND item_seq IN (SELECT value FROM json_each(?)) GROUP BY item_seq, task_seq`,
		)
		.all(workspaceId, jsonList(seqs));
	for (const row of rows) {
		const seq = num(row.item_seq);
		(result.get(seq) ?? result.set(seq, new Map()).get(seq)!).set(num(row.task_seq), figures(row));
	}
	return result;
}

/** `bySession` for many items in one statement: item number → session id → spend; items with no spend are absent. */
export function bySessionFor(
	db: DatabaseSync,
	workspaceId: string,
	seqs: readonly number[],
): Map<number, Map<string, ItemUsageFigures>> {
	const result = new Map<number, Map<string, ItemUsageFigures>>();
	if (seqs.length === 0 || !readable(db)) return result;
	const rows = db
		.prepare(
			`SELECT item_seq, session_id, ${FIGURES} FROM item_usage WHERE workspace_id = ? AND item_seq IN (SELECT value FROM json_each(?)) GROUP BY item_seq, session_id`,
		)
		.all(workspaceId, jsonList(seqs));
	for (const row of rows) {
		const seq = num(row.item_seq);
		(result.get(seq) ?? result.set(seq, new Map()).get(seq)!).set(String(row.session_id), figures(row));
	}
	return result;
}

const spanOf = (row: Row): StateSpan => ({
	state: String(row.state),
	assignee: typeof row.assignee === "string" ? row.assignee : undefined,
	fromAt: num(row.from_at),
	toAt: typeof row.to_at === "number" ? row.to_at : undefined,
});

/** `spans` for many items in one statement: row id → spans, oldest first; items without spans are absent. */
export function spansFor(db: DatabaseSync, itemIds: readonly number[]): Map<number, StateSpan[]> {
	const result = new Map<number, StateSpan[]>();
	if (itemIds.length === 0 || !readable(db)) return result;
	const rows = db
		.prepare(
			"SELECT item_id, state, assignee, from_at, to_at FROM backlog_state_spans WHERE item_id IN (SELECT value FROM json_each(?)) ORDER BY item_id, from_at, rowid",
		)
		.all(jsonList(itemIds));
	for (const row of rows) {
		const id = num(row.item_id);
		(result.get(id) ?? result.set(id, []).get(id)!).push(spanOf(row));
	}
	return result;
}

/** The spans of the item with row id `itemId`, oldest first. */
export function spans(db: DatabaseSync, itemId: number): StateSpan[] {
	if (!readable(db)) return [];
	return db
		.prepare(
			"SELECT state, assignee, from_at, to_at FROM backlog_state_spans WHERE item_id = ? ORDER BY from_at, rowid",
		)
		.all(itemId)
		.map(spanOf);
}

/** When each item entered its current state, by row id: the age a board line shows. */
export function currentSince(db: DatabaseSync, itemIds: readonly number[]): Map<number, number> {
	if (itemIds.length === 0 || !readable(db)) return new Map();
	const rows = db
		.prepare(
			`SELECT item_id, MAX(from_at) AS since FROM backlog_state_spans WHERE to_at IS NULL AND item_id IN ${seqList(itemIds)} GROUP BY item_id`,
		)
		.all(...itemIds);
	return new Map(rows.map((row) => [num(row.item_id), num(row.since)]));
}

/**
 * Before retention deletes old runs (`agentRuns.purgeBefore`, same predicate, same transaction): books each deleted run
 * that was started for an item onto it (basis `run`) unless its session already booked its own requests, so an item's
 * totals outlive its runs and nothing is counted twice. Returns the runs folded.
 */
export function foldRuns(db: DatabaseSync, cutoff: number): number {
	const candidate = db
		.prepare(`SELECT 1 FROM agent_runs r WHERE ${PURGEABLE_RUNS("r")} AND r.backlog_seq IS NOT NULL LIMIT 1`)
		.get(cutoff);
	if (!candidate) return 0;
	ensure(db);
	return Number(
		db
			.prepare(
				`INSERT INTO item_usage (workspace_id, item_seq, task_seq, session_id, basis, held, agent_id, requests, input, output, cache_read, cache_write, cost, unpriced, active_ms, first_at, last_at)
				 SELECT r.backlog_workspace, r.backlog_seq, 0, COALESCE(r.session_id, r.run_id), 'run', '', r.agent_id, 0, r.input, r.output, r.cache_read, r.cache_write, r.cost, r.unpriced,
					MAX(0, COALESCE(r.ended_at, r.started_at) - r.started_at), r.started_at, COALESCE(r.ended_at, r.started_at)
				 FROM agent_runs r
				 WHERE ${PURGEABLE_RUNS("r")} AND r.backlog_workspace IS NOT NULL AND r.backlog_seq IS NOT NULL
				   AND (r.cost > 0 OR r.input + r.output + r.cache_read + r.cache_write > 0)
				   AND NOT EXISTS (SELECT 1 FROM item_usage u WHERE u.workspace_id = r.backlog_workspace AND u.session_id = COALESCE(r.session_id, r.run_id))
				 ON CONFLICT(workspace_id, item_seq, task_seq, session_id, basis, held) DO NOTHING`,
			)
			.run(cutoff).changes,
	);
}

/** Removes a workspace's spend rows (spans go with their items). */
export function purgeWorkspace(db: DatabaseSync, workspaceId: string): number {
	if (!exists(db, "table", "item_usage")) return 0;
	return Number(db.prepare("DELETE FROM item_usage WHERE workspace_id = ?").run(workspaceId).changes);
}

/** Removes every spend row and span. */
export function clear(db: DatabaseSync): number {
	let removed = 0;
	if (exists(db, "table", "item_usage")) removed += Number(db.prepare("DELETE FROM item_usage").run().changes);
	if (exists(db, "table", "backlog_state_spans"))
		removed += Number(db.prepare("DELETE FROM backlog_state_spans").run().changes);
	return removed;
}
