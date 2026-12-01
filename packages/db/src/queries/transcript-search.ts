import type { DatabaseSync } from "node:sqlite";
import { allRows, num } from "../rows.ts";
import { TRANSCRIPT_FTS_SCHEMA } from "../schema-mirror-fts.ts";
import { keptStatement } from "../statements.ts";
import { matchExpressions } from "./backlog-search.ts";
import { type IndexedEntry, indexedEntry } from "./transcript-index.ts";

/**
 * Full-text search over the entries of stored transcripts (`transcript_fts`, `schema-mirror-fts.ts`). `indexEntries`
 * (called by `transcripts.insertEntries`) files each entry as it stores it, in the same transaction, so a just-written entry is found at once and a query
 * reads the index and the hit entries by key, never scanning entries. A search only reads: it never creates the index
 * or files entries. A mirror made before the index gets it at its first write or at `repair`, which files the older
 * entries in bounded steps (the host runs it in the background); until `repair` finishes a search says `pending`. A file
 * with no index (or a handle that cannot build one) returns no hits and `pending`: a search never scans entries.
 */

const RECOVERABLE = /no such module: fts5|readonly|read-only|locked|busy/i;

/**
 * Whether the whole index exists on `db`: the entry table, its key table and the meta table (a file made by an older
 * shape may lack one, which reads as no index until `repair` makes it). A read of the schema each time, so a dropped
 * index reads as pending; nothing is made.
 */
export function hasIndex(db: DatabaseSync): boolean {
	const found = keptStatement(
		db,
		"SELECT count(*) AS n FROM sqlite_schema WHERE type = 'table' AND name IN ('transcript_fts', 'transcript_fts_keys', 'transcript_fts_meta')",
	).get();
	return num(found?.n) === 3;
}

/** Makes the index on `db` when the file has none (cheap: no entry is filed); false where it cannot be made. */
export function ensureIndex(db: DatabaseSync): boolean {
	if (hasIndex(db)) return true;
	try {
		db.exec("SAVEPOINT transcript_fts_build");
		try {
			db.exec(TRANSCRIPT_FTS_SCHEMA);
			db.exec("RELEASE transcript_fts_build");
		} catch (error) {
			db.exec("ROLLBACK TO transcript_fts_build; RELEASE transcript_fts_build");
			throw error;
		}
	} catch (error) {
		if (!(error instanceof Error && RECOVERABLE.test(error.message))) throw error;
		return false;
	}
	return hasIndex(db);
}

/** Files `entry` (no row when it has no text; its key row still marks it filed). */
function file(db: DatabaseSync, sessionId: string, position: number, entry: IndexedEntry | undefined): void {
	const key = keptStatement(db, "INSERT OR IGNORE INTO transcript_fts_keys(session_id, position) VALUES (?, ?)").run(
		sessionId,
		position,
	);
	if (!entry || !key.changes) return;
	keptStatement(db, "INSERT INTO transcript_fts(rowid, body, tool, paths) VALUES (?, ?, ?, ?)").run(
		key.lastInsertRowid,
		entry.body,
		entry.tool,
		entry.paths,
	);
}

/** Files the entries just stored at `rows`' positions; a no-op where the index cannot exist. */
export function indexEntries(
	db: DatabaseSync,
	sessionId: string,
	rows: readonly { position: number; json: string }[],
): void {
	if (rows.length === 0 || !ensureIndex(db)) return;
	for (const { position, json } of rows) file(db, sessionId, position, indexedEntry(json));
}

const REPAIR_SCAN_WINDOW = 2048;
const REPAIR_FILE_BATCH = 64;
const repairCursors = new WeakMap<DatabaseSync, { sessionId: string; position: number }>();

/**
 * Makes the index where the file has none and files the stored entries it lacks (a mirror made before it), walking the
 * `(session_id, position)` covering index from a per-connection cursor in 64-entry savepoints for up to `budgetMs`.
 * Returns true when nothing is left (and marks the index complete), false when a later call must go on.
 */
export function repair(db: DatabaseSync, budgetMs: number): boolean {
	if (!ensureIndex(db)) return false;
	if (metaComplete(db)) return true;
	const deadline = Date.now() + budgetMs;
	let cursor = repairCursors.get(db) ?? { sessionId: "", position: -1 };
	let startedAtStart = cursor.sessionId === "" && cursor.position === -1;
	for (;;) {
		if (Date.now() >= deadline) {
			repairCursors.set(db, cursor);
			return false;
		}
		const window = keptStatement(
			db,
			`WITH scan AS (
				SELECT session_id, position FROM session_entries
				WHERE session_id > ?1 OR (session_id = ?1 AND position > ?2)
				ORDER BY session_id, position LIMIT ${REPAIR_SCAN_WINDOW}
			)
			SELECT COUNT(*) AS n,
				(SELECT session_id FROM scan ORDER BY session_id DESC, position DESC LIMIT 1) AS last_session,
				(SELECT position FROM scan ORDER BY session_id DESC, position DESC LIMIT 1) AS last_position
			FROM scan`,
		).get(cursor.sessionId, cursor.position) as {
			n: number;
			last_session: string | null;
			last_position: number | null;
		};
		if (num(window.n) === 0) {
			if (!startedAtStart) {
				const anyLeft = keptStatement(
					db,
					`SELECT 1 FROM session_entries e
					 LEFT JOIN transcript_fts_keys k ON k.session_id = e.session_id AND k.position = e.position
					 WHERE k.fid IS NULL LIMIT 1`,
				).get();
				if (anyLeft) {
					cursor = { sessionId: "", position: -1 };
					startedAtStart = true;
					repairCursors.set(db, cursor);
					continue;
				}
			}
			break;
		}
		const missing = allRows<{ session_id: string; position: number; data: string }>(
			keptStatement(
				db,
				`WITH scan AS (
					SELECT session_id, position FROM session_entries
					WHERE session_id > ?1 OR (session_id = ?1 AND position > ?2)
					ORDER BY session_id, position LIMIT ${REPAIR_SCAN_WINDOW}
				),
				unfiled AS (
					SELECT s.session_id, s.position FROM scan s
					LEFT JOIN transcript_fts_keys k ON k.session_id = s.session_id AND k.position = s.position
					WHERE k.fid IS NULL ORDER BY s.session_id, s.position LIMIT ${REPAIR_FILE_BATCH}
				)
				SELECT e.session_id, e.position, e.data FROM unfiled u
				JOIN session_entries e ON e.session_id = u.session_id AND e.position = u.position
				ORDER BY u.session_id, u.position`,
			),
			cursor.sessionId,
			cursor.position,
		);
		if (missing.length === 0) {
			cursor = { sessionId: window.last_session!, position: num(window.last_position) };
			repairCursors.set(db, cursor);
			continue;
		}
		try {
			db.exec("SAVEPOINT transcript_fts_fill");
			try {
				for (const row of missing) file(db, row.session_id, num(row.position), indexedEntry(row.data));
				db.exec("RELEASE transcript_fts_fill");
			} catch (error) {
				db.exec("ROLLBACK TO transcript_fts_fill; RELEASE transcript_fts_fill");
				throw error;
			}
		} catch (error) {
			if (!(error instanceof Error && RECOVERABLE.test(error.message))) throw error;
			repairCursors.set(db, cursor);
			return false;
		}
		const last = missing.at(-1)!;
		cursor = { sessionId: last.session_id, position: num(last.position) };
		repairCursors.set(db, cursor);
	}
	try {
		keptStatement(db, "UPDATE transcript_fts_meta SET value = '1' WHERE key = 'complete'").run();
		repairCursors.delete(db);
	} catch (error) {
		if (!(error instanceof Error && RECOVERABLE.test(error.message))) throw error;
		return false;
	}
	return true;
}

/** Whether every stored entry is filed (the index was made in an empty file, or `repair` finished). */
function metaComplete(db: DatabaseSync): boolean {
	return keptStatement(db, "SELECT value FROM transcript_fts_meta WHERE key = 'complete'").get()?.value === "1";
}

/** One matching entry. `score` is higher for a better match (the negated bm25). */
export interface TranscriptMatch {
	sessionId: string;
	entryId: string;
	position: number;
	role: string;
	time?: string;
	score: number;
	/** The text around the match with the words in `[ ]`. */
	snippet: string;
}

export interface TranscriptSearchResult {
	hits: TranscriptMatch[];
	/** Whether the file has the index; false means no hits until `repair` builds it. */
	indexed: boolean;
	/** Every query word is in each hit (not the any-word fallback). */
	complete: boolean;
	/** Entries stored before the index are not all filed yet (`repair` is running): older hits may be missing. */
	pending: boolean;
}

/** BM25 weights in column order: body, tool, paths. A named file or folder counts most. */
const WEIGHTS = "1, 2, 6";

interface Row {
	session_id: string;
	position: number;
	entry_id: string;
	data: string;
	score: number;
	snippet: string;
}

function roleOf(data: string): { role: string; time?: string } {
	const entry = indexedEntry(data);
	return { role: entry?.role ?? "unknown", ...(entry?.time ? { time: entry.time } : {}) };
}

/** The ranked match: the index first, then each hit entry by its key. Parameters: match, sessions (JSON), limit. */
export const RANK_SQL = `SELECT k.session_id, k.position, e.entry_id, e.data, -bm25(transcript_fts, ${WEIGHTS}) AS score,
	snippet(transcript_fts, -1, char(1), char(2), '…', 24) AS snippet
	FROM transcript_fts JOIN transcript_fts_keys k ON k.fid = transcript_fts.rowid
	JOIN session_entries e ON e.session_id = k.session_id AND e.position = k.position
	WHERE transcript_fts MATCH ? AND k.session_id IN (SELECT value FROM json_each(?))
	ORDER BY score DESC, k.fid DESC LIMIT ?`;

function ranked(db: DatabaseSync, match: string, sessionIds: readonly string[], limit: number): Row[] {
	return allRows<Row>(keptStatement(db, RANK_SQL), match, JSON.stringify(sessionIds), limit);
}

const mark = (snippet: string): string =>
	snippet
		.replace(/\u0001/g, "[")
		.replace(/\u0002/g, "]")
		.replace(/\s+/g, " ")
		.trim();

/**
 * The entries of `sessionIds` that match `text`, best first (bm25, equal scores newest first): every word, else any.
 * A path or file name matches as a phrase of its tokens, so `harness-document.ts` and `packages/mcp/` find the entries
 * whose calls or text name them.
 */
export function search(
	db: DatabaseSync,
	text: string,
	sessionIds: readonly string[],
	limit: number,
): TranscriptSearchResult {
	const expressions = matchExpressions(text);
	if (!expressions || sessionIds.length === 0)
		return { hits: [], indexed: hasIndex(db), complete: false, pending: false };
	// No index yet (a mirror older than it, or one this handle cannot write): never scan entries here; repair builds it.
	if (!hasIndex(db)) return { hits: [], indexed: false, complete: false, pending: true };
	const pending = !metaComplete(db);
	let rows = ranked(db, expressions.all, sessionIds, limit);
	const complete = rows.length > 0 || expressions.any === expressions.all;
	if (!complete) rows = ranked(db, expressions.any, sessionIds, limit);
	return {
		indexed: true,
		complete,
		pending,
		hits: rows.map((row) => ({
			sessionId: row.session_id,
			entryId: row.entry_id,
			position: num(row.position),
			...roleOf(row.data),
			score: row.score,
			snippet: mark(row.snippet),
		})),
	};
}
