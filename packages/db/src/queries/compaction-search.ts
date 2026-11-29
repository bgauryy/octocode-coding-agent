import type { DatabaseSync } from "node:sqlite";
import { allRows, num } from "../rows.ts";
import { COMPACTION_FTS_FILL, COMPACTION_FTS_SCHEMA } from "../schema-mirror-fts.ts";
import { matchExpressions } from "./backlog-search.ts";

/**
 * The summary index (`compaction_fts`): triggers on `compaction_summaries` keep one row per summary, Topics included,
 * so `compactions.save` files a summary as it stores it. A mirror made before the index gets it, with every summary
 * filed, at the first save or at the host's background repair; until then, and where it cannot be made (no FTS5, a
 * read-only handle), callers match by substring.
 */

/** Handles whose index is known to exist. */
const ready = new WeakMap<DatabaseSync, boolean>();

/** Whether the summary index exists on `db` (a read; nothing is made). */
export function hasSummaryIndex(db: DatabaseSync): boolean {
	if (ready.get(db)) return true;
	const found = Boolean(
		db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'compaction_fts'").get(),
	);
	if (found) ready.set(db, true);
	return found;
}

/**
 * Makes the index (with its triggers) on `db` when the file has none, filing every summary in one savepoint; false where
 * it cannot be made. `compactions.save` and the host's background repair call it, never a search.
 */
export function ensureSummaryIndex(db: DatabaseSync): boolean {
	if (hasSummaryIndex(db)) return true;
	try {
		db.exec("SAVEPOINT compaction_fts_build");
		try {
			db.exec(`${COMPACTION_FTS_SCHEMA}\n${COMPACTION_FTS_FILL}`);
			db.exec("RELEASE compaction_fts_build");
		} catch (error) {
			db.exec("ROLLBACK TO compaction_fts_build; RELEASE compaction_fts_build");
			throw error;
		}
	} catch (error) {
		if (!(error instanceof Error && /no such module: fts5|readonly|read-only|locked|busy/i.test(error.message)))
			throw error;
		return false;
	}
	return hasSummaryIndex(db);
}

/**
 * The ranked match, narrowed inside the index query to the summaries of `workspace` and of the sessions `own`, and to
 * session ids when `scoped`, so another workspace's matches never use up the limit.
 * Parameters: match, workspace, own (JSON), [session ids (JSON)], limit.
 */
export const rankSql = (scoped: boolean): string =>
	`SELECT compaction_fts.rowid AS seq, -bm25(compaction_fts) AS score FROM compaction_fts
	JOIN compaction_summaries c ON c.seq = compaction_fts.rowid
	WHERE compaction_fts MATCH ? AND (c.workspace_id = ? OR c.session_id IN (SELECT value FROM json_each(?)))${scoped ? "\n	AND c.session_id IN (SELECT value FROM json_each(?))" : ""}
	ORDER BY score DESC, compaction_fts.rowid DESC LIMIT ?`;

/** Which summaries a search may read: a workspace's own and its sessions' `own`, optionally narrowed to session ids. */
export interface SummaryScope {
	workspace: string;
	own: readonly string[];
	sessionIds?: readonly string[];
}

/**
 * The `seq` of the summaries `scope` may read that match `text` (every word, else any), best bm25 first, with their
 * score (higher is better); undefined without an index or a searchable word.
 */
export function rankedSeqs(
	db: DatabaseSync,
	text: string,
	limit: number,
	scope: SummaryScope,
): Array<{ seq: number; score: number }> | undefined {
	const expressions = matchExpressions(text);
	if (!expressions || !hasSummaryIndex(db)) return undefined;
	const sql = db.prepare(rankSql(scope.sessionIds !== undefined));
	const run = (match: string) =>
		allRows<{ seq: number; score: number }>(
			sql,
			match,
			scope.workspace,
			JSON.stringify(scope.own),
			...(scope.sessionIds ? [JSON.stringify(scope.sessionIds)] : []),
			limit,
		).map((row) => ({ seq: num(row.seq), score: row.score }));
	const found = run(expressions.all);
	return found.length || expressions.any === expressions.all ? found : run(expressions.any);
}
