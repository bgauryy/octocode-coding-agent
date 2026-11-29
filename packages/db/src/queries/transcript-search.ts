import type { DatabaseSync } from "node:sqlite";
import { allRows, num } from "../rows.ts";
import { TRANSCRIPT_FTS_SCHEMA } from "../schema-mirror-fts.ts";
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
	const found = db
		.prepare(
			"SELECT count(*) AS n FROM sqlite_schema WHERE type = 'table' AND name IN ('transcript_fts', 'transcript_fts_keys', 'transcript_fts_meta')",
		)
		.get();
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
	const key = db
		.prepare("INSERT OR IGNORE INTO transcript_fts_keys(session_id, position) VALUES (?, ?)")
		.run(sessionId, position);
	if (!entry || !key.changes) return;
	db.prepare("INSERT INTO transcript_fts(rowid, body, tool, paths) VALUES (?, ?, ?, ?)").run(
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

/** Whether `sessionId` has a stored entry the index has not filed. */
const hasUnfiled = (db: DatabaseSync, sessionId: string): boolean =>
	Boolean(
		db
			.prepare(`SELECT 1 FROM session_entries e
				LEFT JOIN transcript_fts_keys k ON k.session_id = e.session_id AND k.position = e.position
				WHERE e.session_id = ? AND k.fid IS NULL LIMIT 1`)
			.get(sessionId),
	);

/**
 * Makes the index where the file has none and files the stored entries it lacks (a mirror made before it), one session
 * per savepoint, for up to `budgetMs`. Returns true when nothing is left (and marks the index complete), false when a
 * later call must go on. Run it in the background, never inside a search.
 */
export function repair(db: DatabaseSync, budgetMs: number): boolean {
	if (!ensureIndex(db)) return false;
	if (metaComplete(db)) return true;
	const deadline = Date.now() + budgetMs;
	const sessions = allRows<{ session_id: string }>(db.prepare("SELECT DISTINCT session_id FROM session_entries")).map(
		(row) => row.session_id,
	);
	for (const sessionId of sessions) {
		if (Date.now() >= deadline) return false;
		if (!hasUnfiled(db, sessionId)) continue;
		try {
			db.exec("SAVEPOINT transcript_fts_fill");
			try {
				const rows = allRows<{ position: number; data: string }>(
					db.prepare(`SELECT e.position, e.data FROM session_entries e
						LEFT JOIN transcript_fts_keys k ON k.session_id = e.session_id AND k.position = e.position
						WHERE e.session_id = ? AND k.fid IS NULL ORDER BY e.position`),
					sessionId,
				);
				for (const row of rows) file(db, sessionId, num(row.position), indexedEntry(row.data));
				db.exec("RELEASE transcript_fts_fill");
			} catch (error) {
				db.exec("ROLLBACK TO transcript_fts_fill; RELEASE transcript_fts_fill");
				throw error;
			}
		} catch (error) {
			if (!(error instanceof Error && RECOVERABLE.test(error.message))) throw error;
			return false;
		}
	}
	try {
		db.prepare("UPDATE transcript_fts_meta SET value = '1' WHERE key = 'complete'").run();
	} catch (error) {
		if (!(error instanceof Error && RECOVERABLE.test(error.message))) throw error;
		return false;
	}
	return true;
}

/** Whether every stored entry is filed (the index was made in an empty file, or `repair` finished). */
function metaComplete(db: DatabaseSync): boolean {
	return db.prepare("SELECT value FROM transcript_fts_meta WHERE key = 'complete'").get()?.value === "1";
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
	return allRows<Row>(db.prepare(RANK_SQL), match, JSON.stringify(sessionIds), limit);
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
