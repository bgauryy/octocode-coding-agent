import type { DatabaseSync } from "node:sqlite";
import { inTransaction } from "./transaction.ts";

/** Maximum file anchors kept per backlog or compaction record (`MAX_MEMORY_SOURCES` parity). */
export const MAX_RECORD_ANCHORS = 8;

export type RecordAnchorStore = "backlog" | "compaction";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS record_anchors (
  workspace_id TEXT NOT NULL,
  store TEXT NOT NULL CHECK(store IN ('backlog','compaction')),
  record_id TEXT NOT NULL,
  anchor TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, store, record_id, anchor)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS record_anchors_lookup ON record_anchors(workspace_id, store, anchor);
`;

/**
 * Connections whose table is known to exist. Only a check made outside a transaction counts: a table created inside one
 * goes away again when it rolls back (a backlog `done` refused after it recorded anchors), so it is checked again.
 */
const ensured = new WeakSet<DatabaseSync>();

const exists = (db: DatabaseSync) =>
	db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'record_anchors'").get() !== undefined;

function readable(db: DatabaseSync): boolean {
	if (ensured.has(db)) return true;
	if (!exists(db)) return false;
	if (!db.isTransaction) ensured.add(db);
	return true;
}

function ensure(db: DatabaseSync): void {
	if (ensured.has(db)) return;
	if (!exists(db)) inTransaction(db, () => db.exec(SCHEMA));
	if (!db.isTransaction) ensured.add(db);
}

/**
 * Merges `anchors` into the stored anchors of `(workspaceId, store, recordId)`, newest additions kept when a newer
 * anchor replaces an older one on the same file path, capped at `MAX_RECORD_ANCHORS`.
 */
export function upsert(
	db: DatabaseSync,
	workspaceId: string,
	store: RecordAnchorStore,
	recordId: string,
	anchors: readonly string[],
	at = Date.now(),
): void {
	const clean = [...new Set(anchors.map((a) => a.trim()).filter(Boolean))].slice(0, MAX_RECORD_ANCHORS);
	if (clean.length === 0) return;
	ensure(db);
	inTransaction(db, () => {
		const existing = forRecord(db, workspaceId, store, recordId);
		const pathOf = (anchor: string) => anchor.replace(/:[1-9]\d*(?:-[1-9]\d*)?$/, "");
		const merged: string[] = [];
		const seenPaths = new Set<string>();
		// New anchors win first (most recent line range), then existing ones up to MAX_RECORD_ANCHORS.
		for (const anchor of [...clean, ...existing]) {
			if (merged.length >= MAX_RECORD_ANCHORS) break;
			const filePath = pathOf(anchor);
			if (seenPaths.has(filePath)) continue;
			seenPaths.add(filePath);
			merged.push(anchor);
		}
		db.prepare("DELETE FROM record_anchors WHERE workspace_id = ? AND store = ? AND record_id = ?").run(
			workspaceId,
			store,
			recordId,
		);
		const insert = db.prepare(
			"INSERT OR IGNORE INTO record_anchors (workspace_id, store, record_id, anchor, created_at) VALUES (?, ?, ?, ?, ?)",
		);
		for (const anchor of merged) insert.run(workspaceId, store, recordId, anchor, at);
	});
}

/** Stored anchors for a single `(workspaceId, store, recordId)` record. */
export function forRecord(db: DatabaseSync, workspaceId: string, store: RecordAnchorStore, recordId: string): string[] {
	if (!readable(db)) return [];
	return db
		.prepare(
			"SELECT anchor FROM record_anchors WHERE workspace_id = ? AND store = ? AND record_id = ? ORDER BY created_at DESC, anchor",
		)
		.all(workspaceId, store, recordId)
		.map((row) => String(row.anchor))
		.slice(0, MAX_RECORD_ANCHORS);
}

/** Batch lookup of stored anchors for `recordIds`, keyed by `recordId`. */
export function byRecordIds(
	db: DatabaseSync,
	workspaceId: string,
	store: RecordAnchorStore,
	recordIds: readonly string[],
): Map<string, string[]> {
	const out = new Map<string, string[]>();
	if (recordIds.length === 0 || !readable(db)) return out;
	const rows = db
		.prepare(
			"SELECT record_id, anchor FROM record_anchors WHERE workspace_id = ? AND store = ? AND record_id IN (SELECT value FROM json_each(?)) ORDER BY created_at DESC, anchor",
		)
		.all(workspaceId, store, JSON.stringify([...new Set(recordIds)]));
	for (const row of rows) {
		const id = String(row.record_id);
		let list = out.get(id);
		if (!list) {
			list = [];
			out.set(id, list);
		}
		if (list.length < MAX_RECORD_ANCHORS) list.push(String(row.anchor));
	}
	return out;
}

const escapeLike = (value: string): string => value.replace(/[\\%_]/g, "\\$&");

/** Record IDs in `(workspaceId, store)` whose stored anchors match any normalized POSIX path or basename in `pathTokens`. */
export function matchingRecordIds(
	db: DatabaseSync,
	workspaceId: string,
	store: RecordAnchorStore,
	pathTokens: readonly string[],
	limit = 50,
): string[] {
	const tokens = [...new Set(pathTokens.map((t) => t.trim().toLowerCase()).filter(Boolean))].slice(0, 12);
	if (tokens.length === 0 || limit <= 0 || !readable(db)) return [];
	const clauses: string[] = [];
	const params: string[] = [];
	for (const token of tokens) {
		const escaped = escapeLike(token);
		clauses.push(
			"(LOWER(anchor) = ? OR LOWER(anchor) LIKE ? ESCAPE '\\' OR LOWER(anchor) LIKE ? ESCAPE '\\' OR LOWER(anchor) LIKE ? ESCAPE '\\')",
		);
		params.push(token, `${escaped}:%`, `%/${escaped}`, `%/${escaped}:%`);
	}
	return db
		.prepare(
			`SELECT DISTINCT record_id FROM record_anchors WHERE workspace_id = ? AND store = ? AND (${clauses.join(" OR ")}) LIMIT ?`,
		)
		.all(workspaceId, store, ...params, limit)
		.map((row) => String(row.record_id));
}

/** Removes compaction anchor rows belonging to erased session IDs (`compaction:<sessionId>:<entryId>`). */
export function eraseSessions(db: DatabaseSync, sessionIds: readonly string[]): number {
	if (sessionIds.length === 0 || !readable(db)) return 0;
	let removed = 0;
	const stmt = db.prepare("DELETE FROM record_anchors WHERE store = 'compaction' AND record_id LIKE ? ESCAPE '\\'");
	for (const id of new Set(sessionIds)) {
		removed += Number(stmt.run(`compaction:${escapeLike(id)}:%`).changes);
	}
	return removed;
}

/** Removes workspace rows on `purge.workspace`, sparing compaction anchors of `keepSessions` on the mirror. */
export function purgeWorkspace(db: DatabaseSync, workspaceId: string, keepSessions: readonly string[] = []): number {
	if (!readable(db)) return 0;
	if (keepSessions.length === 0) {
		return Number(db.prepare("DELETE FROM record_anchors WHERE workspace_id = ?").run(workspaceId).changes);
	}
	const keepClauses = [...new Set(keepSessions)].map(() => "record_id NOT LIKE ? ESCAPE '\\'");
	const keepParams = [...new Set(keepSessions)].map((id) => `compaction:${escapeLike(id)}:%`);
	return Number(
		db
			.prepare(
				`DELETE FROM record_anchors WHERE workspace_id = ? AND (store != 'compaction' OR (${keepClauses.join(" AND ")}))`,
			)
			.run(workspaceId, ...keepParams).changes,
	);
}

/** Removes all rows on `purge.all`, sparing compaction anchors of `keepSessions`. */
export function keepOnly(db: DatabaseSync, keepSessions: readonly string[] = []): number {
	if (!readable(db)) return 0;
	if (keepSessions.length === 0) {
		return Number(db.prepare("DELETE FROM record_anchors").run().changes);
	}
	const keepClauses = [...new Set(keepSessions)].map(() => "record_id NOT LIKE ? ESCAPE '\\'");
	const keepParams = [...new Set(keepSessions)].map((id) => `compaction:${escapeLike(id)}:%`);
	return Number(
		db
			.prepare(`DELETE FROM record_anchors WHERE store != 'compaction' OR (${keepClauses.join(" AND ")})`)
			.run(...keepParams).changes,
	);
}
