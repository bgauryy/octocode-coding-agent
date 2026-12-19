import type { DatabaseSync } from "node:sqlite";
import { allRows, num } from "../rows.ts";
import {
	BACKLOG_FTS_COLUMNS,
	BACKLOG_FTS_FILL,
	BACKLOG_FTS_SCHEMA,
	BACKLOG_FTS_TRIGGERS,
	DROP_BACKLOG_FTS_TRIGGERS,
} from "../schema-backlog-fts.ts";

/** BM25 weights in `BACKLOG_FTS_COLUMNS` order: title, goal, body, why, plan, evidence, paths, notes, completions. */
const WEIGHTS = "8, 3, 1, 2, 1, 3, 4, 1, 2";

/** Which columns a snippet is taken from first: the most telling field that holds a match. */
const SNIPPET_ORDER = ["title", "paths", "goal", "why", "evidence", "completions", "plan", "notes", "body"] as const;

/** Handles whose index is known to exist; a handle where it cannot be made is `false`, and searches use `LIKE`. */
const ready = new WeakMap<DatabaseSync, boolean>();

/**
 * Whether the item index exists on `db`. A file made before the index gets it (and every item filed) on the first
 * search, in one savepoint; where SQLite has no FTS5 or the file cannot be written, it stays absent and the caller
 * falls back to substring search.
 */
export function hasBacklogIndex(db: DatabaseSync): boolean {
	const known = ready.get(db);
	if (known !== undefined) return known;
	let found = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'backlog_fts'").get());
	const triggerRow = found
		? (db
				.prepare("SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = 'backlog_fts_comments_insert'")
				.get() as { sql?: string } | undefined)
		: undefined;
	const needsTriggerUpgrade = found && !triggerRow?.sql?.includes("note_id IS NULL");
	// A missing FTS5 module is permanent for this SQLite build; busy/read-only handles stay uncached so they can retry.
	let noFts = false;
	if (!found || needsTriggerUpgrade) {
		try {
			db.exec("SAVEPOINT backlog_fts_build");
			try {
				if (!found) db.exec(`${DROP_BACKLOG_FTS_TRIGGERS}\n${BACKLOG_FTS_SCHEMA}\n${BACKLOG_FTS_FILL}`);
				else db.exec(`${DROP_BACKLOG_FTS_TRIGGERS}\n${BACKLOG_FTS_TRIGGERS}`);
				db.exec("RELEASE backlog_fts_build");
				found = true;
			} catch (error) {
				db.exec("ROLLBACK TO backlog_fts_build; RELEASE backlog_fts_build");
				throw error;
			}
		} catch (error) {
			if (error instanceof Error && /no such module: fts5/i.test(error.message)) {
				noFts = true;
			} else if (!(error instanceof Error && /readonly|read-only|locked|busy/i.test(error.message))) {
				throw error;
			}
		}
	}
	if (found) ready.set(db, true);
	else if (noFts) ready.set(db, false);
	return found;
}

const STOP_WORDS = new Set("a an and are as at be by for how in is it of on or the to was with".split(" "));

/**
 * One word as FTS5 terms: its tokens as a phrase, and for a camelCase identifier also its parts (`ThemeProvider` →
 * `theme provider`). With `prefix`, a plain word also matches as a prefix (`hig` finds `high`).
 */
function termOf(word: string, prefix: boolean): string | undefined {
	const tokens = word.match(/[\p{L}\p{N}]+/gu);
	if (!tokens) return undefined;
	const phrase = (parts: readonly string[]) => `"${parts.join(" ").toLowerCase()}"`;
	const split = tokens.flatMap((token) => token.match(/\p{Lu}+(?!\p{Ll})|\p{Lu}?\p{Ll}+|\p{N}+/gu) ?? [token]);
	if (split.length > tokens.length) return `(${phrase(tokens)} OR ${phrase(split)})`;
	return prefix && tokens.length === 1 && tokens[0].length >= 2
		? `(${phrase(tokens)} OR ${phrase(tokens)}*)`
		: phrase(tokens);
}

/**
 * The FTS5 queries for free `text`: `all` needs every word, `any` accepts one (stop words dropped, no prefixes). A word with several
 * tokens (a path, a file name, an identifier with `-`, `_` or `.`) is a phrase of them, so `item-route.ts` and
 * `web-daemon/` match the same tokens inside a longer path. Undefined when the text has no letters or digits.
 */
export function matchExpressions(text: string): { all: string; any: string } | undefined {
	const words = text.split(/\s+/);
	const terms = words.flatMap((word) => termOf(word, true) ?? []);
	if (!terms.length) return undefined;
	const content = words
		.filter((word) => !STOP_WORDS.has(word.toLowerCase()))
		.flatMap((word) => termOf(word, false) ?? []);
	return { all: terms.join(" AND "), any: (content.length ? content : terms).join(" OR ") };
}

/**
 * The FTS5 query to run for `text` on `db`: every word required, or, when no item in the filter holds them all, any word (bm25 puts
 * the items with most words first). Undefined without an index or a searchable word.
 */
export function matchExpression(
	db: DatabaseSync,
	text: string,
	scope: { clause: string; args: readonly (string | number)[] },
): string | undefined {
	const expressions = matchExpressions(text);
	if (!expressions || !hasBacklogIndex(db)) return undefined;
	if (expressions.any === expressions.all) return expressions.all;
	return db
		.prepare(
			`SELECT 1 FROM backlog b WHERE ${scope.clause} AND b.id IN (SELECT rowid FROM backlog_fts WHERE backlog_fts MATCH ?) LIMIT 1`,
		)
		.get(...scope.args, expressions.all)
		? expressions.all
		: expressions.any;
}

/** The row ids of the items of `repo` whose indexed text matches `text` (empty without an index or a searchable word). */
export function textMatchIds(db: DatabaseSync, repo: string, text: string): Set<number> {
	const match = matchExpression(db, text, { clause: "b.workspace_id = ?", args: [repo] });
	if (!match) return new Set();
	return new Set(
		allRows<{ id: number }>(
			db.prepare(
				"SELECT f.rowid AS id FROM backlog_fts f JOIN backlog b ON b.id = f.rowid WHERE backlog_fts MATCH ? AND b.workspace_id = ?",
			),
			match,
			repo,
		).map((row) => num(row.id)),
	);
}

/** Where one item matched: the field, and the text around the match with the words in `[ ]`. */
export interface TextSnippet {
	field: string;
	snippet: string;
}

/** For each of the items `ids` that `text` matches, the best field and a snippet of it. */
export function textSnippets(db: DatabaseSync, ids: readonly number[], text: string): Map<number, TextSnippet> {
	const out = new Map<number, TextSnippet>();
	const match = ids.length
		? matchExpression(db, text, { clause: "b.id IN (SELECT value FROM json_each(?))", args: [JSON.stringify(ids)] })
		: undefined;
	if (!match) return out;
	const columns = BACKLOG_FTS_COLUMNS.map(
		(_, at) => `snippet(backlog_fts, ${at}, char(1), char(2), '…', 14) AS c${at}`,
	).join(", ");
	const rows = allRows<Record<string, string | number>>(
		db.prepare(
			`SELECT rowid AS id, ${columns} FROM backlog_fts WHERE backlog_fts MATCH ? AND rowid IN (SELECT value FROM json_each(?))`,
		),
		match,
		JSON.stringify(ids),
	);
	for (const row of rows) {
		// Control-character markers: a field's own `[` (a "[WIP] …" title) must not read as a match.
		const best = SNIPPET_ORDER.find((field) =>
			String(row[`c${BACKLOG_FTS_COLUMNS.indexOf(field)}`]).includes("\u0001"),
		);
		if (best)
			out.set(num(row.id), {
				field: best,
				snippet: String(row[`c${BACKLOG_FTS_COLUMNS.indexOf(best)}`])
					.replace(/\u0001/g, "[")
					.replace(/\u0002/g, "]")
					.replace(/\s+/g, " ")
					.trim(),
			});
	}
	return out;
}

/** The `ORDER BY` source: a CTE of every match with its score, to join as `h` (lower score is better). */
export const RELEVANCE_CTE = `WITH h(id, score) AS (SELECT rowid, bm25(backlog_fts, ${WEIGHTS}) FROM backlog_fts WHERE backlog_fts MATCH ?)`;
