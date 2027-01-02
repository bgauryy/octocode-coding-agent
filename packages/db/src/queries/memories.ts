import type { DatabaseSync } from "node:sqlite";
import { num, type Row } from "../rows.ts";

export type MemoryScope = "global" | "project" | "workspace";
export interface MemoryContext {
	repoKey: string;
	workspaceId?: string;
}
/** A read with `all` sees global notes, repository notes and this workspace's notes. */
export type ScopeFilter = MemoryScope | "all";
/** Narrows a list or count: only pinned memories, only one kind, and none of the `exclude` ids (those already in context). */
export interface MemoryFilter {
	/** Which notes a read sees (default `notes`): see `HIDDEN_TAGS`. */
	show?: MemoryShow;
	pinnedOnly?: boolean;
	kind?: string;
	exclude?: ReadonlySet<number>;
}

/**
 * Keyword tags that take a row out of ordinary reads (no new column): a queued lesson candidate, a candidate drawn from
 * outside text, and a note a consolidation pass retired. `getById` style reads (`visible`) still see them.
 */
export const CANDIDATE_TAG = "memory-candidate";
export const QUARANTINE_TAG = "memory-quarantined";
export const RETIRED_TAG = "memory-retired";
const HIDDEN_TAGS = [CANDIDATE_TAG, QUARANTINE_TAG, RETIRED_TAG] as const;
/** `notes`: saved notes only; `candidates`: queued and quarantined candidates; `retired`: archived by a pass; `all`. */
export type MemoryShow = "notes" | "candidates" | "retired" | "all";

const hasTag = (tag: string) => `instr(' ' || m.keywords || ' ', ' ${tag} ') > 0`;
/** SQL restricting `m` to the rows `show` names (constants only, no parameters). */
function showSql(show: MemoryShow = "notes"): string {
	if (show === "all") return "1";
	if (show === "retired") return hasTag(RETIRED_TAG);
	if (show === "candidates")
		return `(${hasTag(CANDIDATE_TAG)} OR ${hasTag(QUARANTINE_TAG)}) AND NOT ${hasTag(RETIRED_TAG)}`;
	return HIDDEN_TAGS.map((tag) => `NOT ${hasTag(tag)}`).join(" AND ");
}

/** BM25 column weights for (title, keywords, body), in memories_fts column order. */
const BM25_WEIGHTS = "5.0, 3.0, 1.0";

/** SQL and parameters restricting `m` to the memories `scope` sees from repository `repoKey`. */
function scopeSql(context: MemoryContext, scope: ScopeFilter): { sql: string; params: string[] } {
	const { repoKey: project, workspaceId } = context;
	if (scope === "global") return { sql: "m.scope = 'global'", params: [] };
	if (scope === "workspace")
		return { sql: "m.scope = 'workspace' AND m.workspace_id = ?", params: [workspaceId ?? ""] };
	if (scope === "project") return { sql: "m.scope = 'project' AND m.repo_key = ?", params: [project] };
	return {
		sql: "(m.scope = 'global' OR (m.scope = 'project' AND m.repo_key = ?) OR (m.scope = 'workspace' AND m.workspace_id = ?))",
		params: [project, workspaceId ?? ""],
	};
}
/** `scopeSql` narrowed by `options`: only pinned memories, only one kind, and none of the `exclude` ids. */
function filterSql(
	repoKey: MemoryContext,
	scope: ScopeFilter,
	options: MemoryFilter,
): { sql: string; params: string[] } {
	const where = scopeSql(repoKey, scope);
	return {
		sql: `${where.sql} AND ${showSql(options.show)}${options.pinnedOnly ? " AND m.pinned = 1" : ""}${options.kind ? " AND m.kind = ?" : ""}${options.exclude?.size ? " AND m.id NOT IN (SELECT value FROM json_each(?))" : ""}`,
		params: [
			...where.params,
			...(options.kind ? [options.kind] : []),
			...(options.exclude?.size ? [JSON.stringify([...options.exclude])] : []),
		],
	};
}

/** A memory visible from `repoKey` (global, or project of that repository), else undefined. */
export function visible(db: DatabaseSync, repoKey: MemoryContext, id: number): Row | undefined {
	const scope = scopeSql(repoKey, "all");
	return db.prepare(`SELECT m.* FROM memories m WHERE m.id = ? AND ${scope.sql}`).get(id, ...scope.params);
}

/** Pinned first, then most recently updated. */
export function list(
	db: DatabaseSync,
	repoKey: MemoryContext,
	scope: ScopeFilter,
	limit: number,
	options: MemoryFilter,
): Row[] {
	const where = filterSql(repoKey, scope, options);
	return db
		.prepare(
			`SELECT m.* FROM memories m WHERE ${where.sql} ORDER BY m.pinned DESC, m.updated_at DESC, m.id DESC LIMIT ?`,
		)
		.all(...where.params, limit);
}

/** The id and title of every saved note `repoKey` sees (no retired note, no candidate), with no body and no limit. */
export function titles(
	db: DatabaseSync,
	repoKey: MemoryContext,
	titleOnly = false,
): Array<{ id: number; title: string }> {
	const scope = scopeSql(repoKey, "all");
	return db
		.prepare(
			`SELECT m.id, m.title FROM memories m WHERE (${scope.sql}) AND ${showSql()}${titleOnly ? " AND (m.body = '' OR m.body = m.title)" : ""}`,
		)
		.all(...scope.params)
		.map((row) => ({ id: num(row.id), title: String(row.title) }));
}

/** The `updatedAt` of each of `ids` that still exists, in one query. */
export function updatedAt(db: DatabaseSync, context: MemoryContext, ids: readonly number[]): Map<number, number> {
	const scope = scopeSql(context, "all");
	const rows = db
		.prepare(`SELECT id, updated_at FROM memories AS m WHERE id IN (SELECT value FROM json_each(?)) AND ${scope.sql}`)
		.all(JSON.stringify(ids), ...scope.params) as Row[];
	return new Map(rows.map((row) => [num(row.id), num(row.updated_at)]));
}

export function count(db: DatabaseSync, repoKey: MemoryContext, scope: ScopeFilter, options: MemoryFilter): number {
	const where = filterSql(repoKey, scope, options);
	const row = db.prepare(`SELECT count(*) AS n FROM memories m WHERE ${where.sql}`).get(...where.params) as Row;
	return num(row.n);
}

/** The notes `scope` sees whose title, keywords or body contain one of `texts` (letter case ignored), newest first. */
export function mentioning(
	db: DatabaseSync,
	repoKey: MemoryContext,
	texts: readonly string[],
	scope: ScopeFilter,
	limit: number,
): Row[] {
	if (texts.length === 0) return [];
	const where = scopeSql(repoKey, scope);
	const one = "instr(lower(m.title || ' ' || m.keywords || ' ' || m.body), ?) > 0";
	return db
		.prepare(
			`SELECT m.* FROM memories m WHERE ${where.sql} AND ${showSql()} AND (${texts.map(() => one).join(" OR ")}) ORDER BY m.updated_at DESC, m.id DESC LIMIT ?`,
		)
		.all(...where.params, ...texts.map((text) => text.toLowerCase()), limit);
}

/** FTS5 matches of `match`, best first, each row carrying `bm25_score` (lower is better, negative for matches). */
export function searchFts(
	db: DatabaseSync,
	repoKey: MemoryContext,
	match: string,
	scope: ScopeFilter,
	exclude: ReadonlySet<number>,
	limit: number,
): Row[] {
	const where = scopeSql(repoKey, scope);
	return db
		.prepare(
			`SELECT m.*, bm25(memories_fts, ${BM25_WEIGHTS}) AS bm25_score FROM memories_fts JOIN memories m ON m.id = memories_fts.rowid ` +
				`WHERE memories_fts MATCH ? AND ${where.sql} AND ${showSql()} AND m.id NOT IN (SELECT value FROM json_each(?)) ORDER BY bm25_score, m.id DESC LIMIT ?`,
		)
		.all(match, ...where.params, JSON.stringify([...exclude]), limit);
}

/**
 * How many notes `scope` sees match each of `words` (letters and digits only, so each is a safe quoted FTS5 term), in one
 * statement of one index lookup per word. Parallel to `words`.
 */
export function documentFrequencies(
	db: DatabaseSync,
	repoKey: MemoryContext,
	words: readonly string[],
	scope: ScopeFilter,
): number[] {
	if (words.length === 0) return [];
	const where = scopeSql(repoKey, scope);
	const one = `(SELECT count(*) FROM memories_fts JOIN memories m ON m.id = memories_fts.rowid WHERE memories_fts MATCH ? AND ${where.sql} AND ${showSql()})`;
	const row = db
		.prepare(`SELECT ${words.map((_, i) => `${one} AS n${i}`).join(", ")}`)
		.get(...words.flatMap((word) => [`"${word}"`, ...where.params])) as Row;
	return words.map((_, i) => num(row[`n${i}`]));
}

/** The searchable text of every memory, whatever its scope: an offline report replays stored prompts against it. */
export function texts(db: DatabaseSync): Array<{ title: string; keywords: string; body: string }> {
	return db
		.prepare("SELECT title, keywords, body FROM memories ORDER BY id")
		.all()
		.map((row) => ({ title: String(row.title), keywords: String(row.keywords), body: String(row.body) }));
}

/** The newest `limit` memories of `scope`, for the search that scores them in memory (no FTS5). */
export function newest(db: DatabaseSync, repoKey: MemoryContext, scope: ScopeFilter, limit: number): Row[] {
	const where = scopeSql(repoKey, scope);
	return db
		.prepare(`SELECT m.* FROM memories m WHERE ${where.sql} AND ${showSql()} ORDER BY m.updated_at DESC LIMIT ?`)
		.all(...where.params, limit);
}

/**
 * Memories of `scope` that were never handed to the model or were last updated before `before`, oldest update first:
 * what `/memory review` offers to edit or delete.
 */
export function forReview(
	db: DatabaseSync,
	repoKey: MemoryContext,
	scope: ScopeFilter,
	before: number,
	limit: number,
): Row[] {
	const where = scopeSql(repoKey, scope);
	return db
		.prepare(
			`SELECT m.* FROM memories m WHERE ${where.sql} AND ${showSql()} AND (m.use_count = 0 OR m.updated_at < ?) ORDER BY m.updated_at ASC, m.id ASC LIMIT ?`,
		)
		.all(...where.params, before, limit);
}

export interface NewMemory {
	scope: MemoryScope;
	repoKey: string | null;
	workspaceId: string | null;
	kind: string;
	title: string;
	body: string;
	keywords: string;
	pinned: boolean;
	author: string;
	sourceSession: string | null;
	now: number;
}

function memoryValues(memory: Omit<NewMemory, "sourceSession">) {
	return [
		memory.scope,
		memory.repoKey,
		memory.workspaceId,
		memory.kind,
		memory.title,
		memory.body,
		memory.keywords,
		memory.pinned ? 1 : 0,
		memory.author,
	] as const;
}

export function insert(db: DatabaseSync, memory: NewMemory): number {
	const result = db
		.prepare(
			"INSERT INTO memories (scope, repo_key, workspace_id, kind, title, body, keywords, pinned, author, source_session, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
		)
		.run(...memoryValues(memory), memory.sourceSession, memory.now, memory.now);
	return Number(result.lastInsertRowid);
}

/** Rewrites memory `id` (its creation time and source session stay). */
export function update(db: DatabaseSync, id: number, memory: Omit<NewMemory, "sourceSession">): void {
	db.prepare(
		"UPDATE memories SET scope = ?, repo_key = ?, workspace_id = ?, kind = ?, title = ?, body = ?, keywords = ?, pinned = ?, author = ?, updated_at = ? WHERE id = ?",
	).run(...memoryValues(memory), memory.now, id);
}

export function remove(db: DatabaseSync, id: number): void {
	db.prepare("DELETE FROM memories WHERE id = ?").run(id);
}

/** Sets the keywords (and body) of `id` without the save path's duplicate check: a pass tagging or untagging a note. Its source anchors move to the new revision. */
export function retag(db: DatabaseSync, id: number, change: { keywords: string; body: string; now: number }): void {
	const before = db.prepare("SELECT updated_at FROM memories WHERE id = ?").get(id);
	db.prepare("UPDATE memories SET keywords = ?, body = ?, updated_at = ? WHERE id = ?").run(
		change.keywords,
		change.body,
		change.now,
		id,
	);
	// Source anchors name the revision they were linked at: a retag keeps them on the note.
	if (before) {
		db.prepare("UPDATE memory_sources SET revision = ? WHERE memory_id = ? AND revision = ?").run(
			change.now,
			id,
			num(before.updated_at),
		);
	}
}

/** Records that each of `ids` was handed to the model; `read`: the model asked for the whole note. */
export function markUsed(
	db: DatabaseSync,
	context: MemoryContext,
	ids: readonly number[],
	now: number,
	read = false,
): void {
	const scope = scopeSql(context, "all");
	db.prepare(
		`UPDATE memories AS m SET last_used = ?, use_count = use_count + 1${read ? ", read_count = read_count + 1" : ""} WHERE id IN (SELECT value FROM json_each(?)) AND ${scope.sql}`,
	).run(now, JSON.stringify(ids), ...scope.params);
}

/** Pinned first, then last edit, with id breaking ties. */
export interface MemoryCursor {
	pinned: number;
	updated: number;
	id: number;
}
export function scan(
	db: DatabaseSync,
	context: MemoryContext,
	scope: ScopeFilter,
	before: MemoryCursor,
	limit: number,
): Row[] {
	const where = scopeSql(context, scope);
	return db
		.prepare(`SELECT m.* FROM memories m WHERE ${where.sql} AND ${showSql()} AND (m.pinned,m.updated_at,m.id) < (?,?,?)
		ORDER BY m.pinned DESC,m.updated_at DESC,m.id DESC LIMIT ?`)
		.all(...where.params, before.pinned, before.updated, before.id, limit);
}
