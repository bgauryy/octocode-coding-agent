import type { DatabaseSync } from "node:sqlite";
import type { Row } from "../rows.ts";
import { keptStatement } from "../statements.ts";
import { CANDIDATE_TAG, type MemoryContext, QUARANTINE_TAG, RETIRED_TAG, type ScopeFilter } from "./memories.ts";

/** The most source anchors one note revision keeps. */
export const MAX_MEMORY_SOURCES = 8;

/** Whether any note has unfinalized pending source rows, checked via the partial index without taking a write lock. */
export function hasPending(db: DatabaseSync): boolean {
	return keptStatement(db, "SELECT 1 FROM memory_sources WHERE state = 'pending' LIMIT 1").get() !== undefined;
}

/**
 * Records `anchors` (already validated text forms, at most `MAX_MEMORY_SOURCES`) as pending for revision `revision` of
 * note `memoryId`. Earlier pending rows of the note go: only the latest save can still be finalized.
 */
export function addPending(
	db: DatabaseSync,
	memoryId: number,
	revision: number,
	anchors: readonly string[],
	now: number,
): void {
	keptStatement(db, "DELETE FROM memory_sources WHERE memory_id = ? AND state = 'pending'").run(memoryId);
	const insert = keptStatement(
		db,
		"INSERT OR IGNORE INTO memory_sources (memory_id, revision, anchor, state, created_at) VALUES (?, ?, ?, 'pending', ?)",
	);
	for (const anchor of anchors.slice(0, MAX_MEMORY_SOURCES)) insert.run(memoryId, revision, anchor, now);
}

/** Makes the pending rows of `memoryId` at `revision` final and drops the note's rows of other revisions. */
export function finalize(db: DatabaseSync, memoryId: number, revision: number): void {
	keptStatement(db, "DELETE FROM memory_sources WHERE memory_id = ? AND revision <> ?").run(memoryId, revision);
	keptStatement(
		db,
		"UPDATE memory_sources SET state = 'final' WHERE memory_id = ? AND revision = ? AND state = 'pending'",
	).run(memoryId, revision);
}

/**
 * Settles pending rows left by an interrupted save: those whose revision is the saved note's current `updated_at` are
 * finalized, the others dropped. Idempotent; returns how many rows were finalized.
 */
export function reconcile(db: DatabaseSync): number {
	// Older revisions of a note whose pending rows match its saved content go first, as `finalize` drops them.
	db.prepare(
		`DELETE FROM memory_sources WHERE memory_id IN (
			SELECT s.memory_id FROM memory_sources s JOIN memories m ON m.id = s.memory_id AND m.updated_at = s.revision
			WHERE s.state = 'pending'
		) AND revision <> (SELECT updated_at FROM memories WHERE id = memory_id)`,
	).run();
	const finalized = db
		.prepare(
			`UPDATE memory_sources SET state = 'final' WHERE state = 'pending'
			AND revision = (SELECT updated_at FROM memories WHERE id = memory_id)`,
		)
		.run().changes;
	db.prepare("DELETE FROM memory_sources WHERE state = 'pending'").run();
	return Number(finalized);
}

/** The final anchors of `memoryId` at `revision`, oldest first: links whose note still has the content they were made for. */
export function finalAnchors(db: DatabaseSync, memoryId: number, revision: number): string[] {
	return keptStatement(
		db,
		"SELECT anchor FROM memory_sources WHERE memory_id = ? AND revision = ? AND state = 'final' ORDER BY created_at, anchor LIMIT ?",
	)
		.all(memoryId, revision, MAX_MEMORY_SOURCES)
		.map((row) => String(row.anchor));
}

/** Every row of `memoryId`, for tests and diagnostics. */
export function rowsOf(db: DatabaseSync, memoryId: number): Array<{ revision: number; anchor: string; state: string }> {
	return db
		.prepare("SELECT revision, anchor, state FROM memory_sources WHERE memory_id = ? ORDER BY revision, anchor")
		.all(memoryId)
		.map((row) => ({ revision: Number(row.revision), anchor: String(row.anchor), state: String(row.state) }));
}

/**
 * Batch lookup of final anchors for `items`, keyed by `memory.id`. Only rows matching each item's current
 * `updatedAt` revision are returned, ordered oldest first and capped at `MAX_MEMORY_SOURCES` per note.
 */
export function finalAnchorsByMemoryIds(
	db: DatabaseSync,
	items: ReadonlyArray<{ id: number; updatedAt: number }>,
): Map<number, string[]> {
	const out = new Map<number, string[]>();
	if (items.length === 0) return out;
	const revisions = new Map<number, number>();
	for (const item of items) revisions.set(item.id, item.updatedAt);
	const rows = keptStatement(
		db,
		"SELECT memory_id, revision, anchor FROM memory_sources WHERE memory_id IN (SELECT value FROM json_each(?)) AND state = 'final' ORDER BY created_at, anchor",
	).all(JSON.stringify([...revisions.keys()]));
	for (const row of rows) {
		const id = Number(row.memory_id);
		if (revisions.get(id) !== Number(row.revision)) continue;
		let list = out.get(id);
		if (!list) {
			list = [];
			out.set(id, list);
		}
		if (list.length < MAX_MEMORY_SOURCES) list.push(String(row.anchor));
	}
	return out;
}

const HIDDEN_TAGS = [CANDIDATE_TAG, QUARANTINE_TAG, RETIRED_TAG] as const;
const visibleNotesSql = HIDDEN_TAGS.map((tag) => `NOT instr(' ' || m.keywords || ' ', ' ${tag} ') > 0`).join(" AND ");

function scopeWhere(context: MemoryContext, scope: ScopeFilter): { sql: string; params: string[] } {
	if (scope === "global") return { sql: "m.scope = 'global'", params: [] };
	if (scope === "workspace")
		return { sql: "m.scope = 'workspace' AND m.workspace_id = ?", params: [context.workspaceId ?? ""] };
	if (scope === "project") return { sql: "m.scope = 'project' AND m.repo_key = ?", params: [context.repoKey] };
	return {
		sql: "(m.scope = 'global' OR (m.scope = 'project' AND m.repo_key = ?) OR (m.scope = 'workspace' AND m.workspace_id = ?))",
		params: [context.repoKey, context.workspaceId ?? ""],
	};
}

/** A global note does not say which repository its relative file anchors belong to, so they match no file here. */
const HAS_REPOSITORY = "m.scope <> 'global'";

const escapeLike = (value: string): string => value.replace(/[\\%_]/g, "\\$&");

/** Visible workspace and project memories with a final anchor to a file below one of `folders` (workspace-relative POSIX paths), newest first. */
export function memoriesBelowFolders(
	db: DatabaseSync,
	context: MemoryContext,
	scope: ScopeFilter,
	folders: readonly string[],
	limit: number,
): Row[] {
	const names = [...new Set(folders.map((folder) => folder.trim().replace(/\/+$/, "").toLowerCase()).filter(Boolean))];
	if (names.length === 0) return [];
	const where = scopeWhere(context, scope);
	return db
		.prepare(
			`SELECT DISTINCT m.* FROM memories m JOIN memory_sources s ON s.memory_id = m.id AND s.revision = m.updated_at AND s.state = 'final' ` +
				`WHERE ${where.sql} AND ${HAS_REPOSITORY} AND ${visibleNotesSql} AND (${names.map(() => "LOWER(s.anchor) LIKE ? ESCAPE '\\'").join(" OR ")}) ` +
				`ORDER BY m.updated_at DESC, m.id DESC LIMIT ?`,
		)
		.all(...where.params, ...names.map((name) => `${escapeLike(name)}/%`), limit);
}

/**
 * Visible workspace and project memories whose final anchors match any of `pathTokens` (normalized POSIX workspace-relative paths or
 * basenames), respecting workspace/project/global scope isolation and excluding hidden tags and `exclude` ids.
 */
export function memoriesByAnchorMatch(
	db: DatabaseSync,
	context: MemoryContext,
	scope: ScopeFilter,
	pathTokens: readonly string[],
	exclude: ReadonlySet<number>,
	limit: number,
): Row[] {
	const tokens = [...new Set(pathTokens.map((t) => t.trim().toLowerCase()).filter(Boolean))].slice(0, 12);
	if (tokens.length === 0 || limit <= 0) return [];
	const where = scopeWhere(context, scope);
	const anchorClauses: string[] = [];
	const anchorParams: string[] = [];
	for (const token of tokens) {
		const escaped = escapeLike(token);
		anchorClauses.push(
			"(LOWER(s.anchor) = ? OR LOWER(s.anchor) LIKE ? ESCAPE '\\' OR LOWER(s.anchor) LIKE ? ESCAPE '\\' OR LOWER(s.anchor) LIKE ? ESCAPE '\\')",
		);
		anchorParams.push(token, `${escaped}:%`, `%/${escaped}`, `%/${escaped}:%`);
	}
	return db
		.prepare(
			`SELECT DISTINCT m.* FROM memories m JOIN memory_sources s ON s.memory_id = m.id AND s.revision = m.updated_at AND s.state = 'final' ` +
				`WHERE ${where.sql} AND ${HAS_REPOSITORY} AND ${visibleNotesSql} AND m.id NOT IN (SELECT value FROM json_each(?)) ` +
				`AND (${anchorClauses.join(" OR ")}) ORDER BY m.updated_at DESC, m.id DESC LIMIT ?`,
		)
		.all(...where.params, JSON.stringify([...exclude]), ...anchorParams, limit);
}
