import type { DatabaseSync } from "node:sqlite";
import { allRows, type Row } from "../rows.ts";

/** One recorded change: who wrote `path` (workspace-relative), with which tool, when, and why. */
export interface EditRecord {
	path: string;
	agent: string;
	tool: string;
	at: number;
	/** The call's `reason`. */
	reason?: string;
	/** The call's `mainGoal`. */
	mainGoal?: string;
	/** The backlog item the writer worked on. */
	item?: string;
	session?: string;
	added?: number;
	removed?: number;
}

/** Records that `agent` changed each of `paths` (workspace-relative) with `tool` at `at`. */
export function record(
	db: DatabaseSync,
	workspace: string,
	paths: string[],
	agent: string,
	tool: string,
	at: number,
): void {
	recordAll(
		db,
		workspace,
		paths.map((path) => ({ path, agent, tool, at })),
	);
}

/** Records each change with what the writer said about it. */
export function recordAll(db: DatabaseSync, workspace: string, rows: EditRecord[]): void {
	const insert = db.prepare(
		"INSERT INTO edits (workspace_id, path, agent, tool, at, reason, main_goal, item, session, added, removed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
	);
	for (const row of rows)
		insert.run(
			workspace,
			row.path,
			row.agent,
			row.tool,
			row.at,
			row.reason ?? null,
			row.mainGoal ?? null,
			row.item ?? null,
			row.session ?? null,
			row.added ?? null,
			row.removed ?? null,
		);
}

interface EditRow {
	path: string;
	agent: string;
	tool: string;
	at: number;
	reason: string | null;
	main_goal: string | null;
	item: string | null;
	session: string | null;
	added: number | null;
	removed: number | null;
}

const fromRow = (row: EditRow): EditRecord => ({
	path: row.path,
	agent: row.agent,
	tool: row.tool,
	at: row.at,
	...(row.reason == null ? {} : { reason: row.reason }),
	...(row.main_goal == null ? {} : { mainGoal: row.main_goal }),
	...(row.item == null ? {} : { item: row.item }),
	...(row.session == null ? {} : { session: row.session }),
	...(row.added == null ? {} : { added: row.added }),
	...(row.removed == null ? {} : { removed: row.removed }),
});

/** The newest `limit` changes of each of `paths`, newest first; a path with none is absent from the map. */
export function recent(db: DatabaseSync, workspace: string, paths: string[], limit = 3): Map<string, EditRecord[]> {
	const found = new Map<string, EditRecord[]>();
	const select = db.prepare(
		"SELECT path, agent, tool, at, reason, main_goal, item, session, added, removed FROM edits WHERE workspace_id = ? AND path = ? ORDER BY at DESC, id DESC LIMIT ?",
	);
	for (const file of new Set(paths)) {
		const rows = allRows<EditRow>(select, workspace, file, limit);
		if (rows.length > 0) found.set(file, rows.map(fromRow));
	}
	return found;
}

/**
 * The changes after `since` grouped by path, agent and tool, newest first (with their last time and count), optionally
 * only by `agent`.
 */
export function changesSince(db: DatabaseSync, workspace: string, since: number, agent?: string): Row[] {
	const byAgent = agent === undefined ? "" : " AND agent = ?";
	return db
		.prepare(
			// Writes within one millisecond share `at`; the row id, assigned in insertion order, decides which is newer.
			`SELECT g.path, g.agent, g.tool, g.at, g.count, g.seq, e.reason FROM (SELECT path, agent, tool, MAX(at) AS at, COUNT(*) AS count, MAX(id) AS seq FROM edits WHERE workspace_id = ? AND at > ?${byAgent} GROUP BY path, agent, tool) g JOIN edits e ON e.id = g.seq ORDER BY g.at DESC, g.seq DESC, g.path`,
		)
		.all(workspace, since, ...(agent === undefined ? [] : [agent]));
}

/** Gives the changes `from` made at or after `since` to `to`. */
export function reassign(db: DatabaseSync, workspace: string, from: string, to: string, since: number): void {
	db.prepare("UPDATE edits SET agent = ? WHERE workspace_id = ? AND agent = ? AND at >= ?").run(
		to,
		workspace,
		from,
		since,
	);
}

/** Deletes the changes recorded before `before`. */
export function pruneBefore(db: DatabaseSync, before: number): void {
	db.prepare("DELETE FROM edits WHERE at < ?").run(before);
}
