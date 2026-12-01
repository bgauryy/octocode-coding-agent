import type { DatabaseSync } from "node:sqlite";
import { allRows, num } from "../rows.ts";
import { keptStatement } from "../statements.ts";
import { BOARD_ORDER } from "./backlog-items.ts";

/** Every comment of every item in `repo`, grouped by item row id, oldest first (`ORDER BY id`). */
export function commentsForRepo(
	db: DatabaseSync,
	repo: string,
): Map<number, Array<{ id: number; at: number; author: string; text: string }>> {
	const out = new Map<number, Array<{ id: number; at: number; author: string; text: string }>>();
	const rows = allRows<{ item: number; id: number; at: number; author: string; text: string }>(
		keptStatement(
			db,
			`SELECT c.item, c.id, c.at, c.author, c.text
			 FROM backlog_comments c JOIN backlog b ON b.id = c.item
			 WHERE b.workspace_id = ? ORDER BY c.item, c.id`,
		),
		repo,
	);
	for (const row of rows) {
		const item = num(row.item);
		let list = out.get(item);
		if (!list) out.set(item, (list = []));
		list.push({ id: num(row.id), at: num(row.at), author: row.author, text: row.text });
	}
	return out;
}

/** Every note of every item in `repo`, grouped by item row id, oldest first (`ORDER BY at ASC, id ASC`). */
export function notesForRepo(
	db: DatabaseSync,
	repo: string,
): Map<number, Array<{ at: number; author: string; kind: string; text: string }>> {
	const out = new Map<number, Array<{ at: number; author: string; kind: string; text: string }>>();
	const rows = allRows<{ item: number; at: number; author: string; kind: string; text: string }>(
		keptStatement(
			db,
			`SELECT n.item, n.at, n.author, n.kind, n.text
			 FROM backlog_notes n JOIN backlog b ON b.id = n.item
			 WHERE b.workspace_id = ? ORDER BY n.item, n.at ASC, n.id ASC`,
		),
		repo,
	);
	for (const row of rows) {
		const item = num(row.item);
		let list = out.get(item);
		if (!list) out.set(item, (list = []));
		list.push({ at: num(row.at), author: row.author, kind: row.kind, text: row.text });
	}
	return out;
}

/** Stored states of direct children per parent row id in `repo`, for deriving every epic's state in one query. */
export function childStatesForRepo(db: DatabaseSync, repo: string): Map<number, string[]> {
	const out = new Map<number, string[]>();
	const rows = allRows<{ parent_id: number; state: string }>(
		keptStatement(db, "SELECT parent_id, state FROM backlog WHERE workspace_id = ? AND parent_id IS NOT NULL"),
		repo,
	);
	for (const row of rows) {
		const parent = num(row.parent_id);
		let list = out.get(parent);
		if (!list) out.set(parent, (list = []));
		list.push(row.state);
	}
	return out;
}

/** Sequence numbers of items derived from each origin row id in `repo`, in board order, in one query. */
export function derivedSeqsForRepo(db: DatabaseSync, repo: string): Map<number, number[]> {
	const out = new Map<number, number[]>();
	const rows = allRows<{ from_item: number; seq: number }>(
		keptStatement(
			db,
			`SELECT b.from_item, b.seq FROM backlog b
			 WHERE b.workspace_id = ? AND b.from_item IS NOT NULL
			 ORDER BY b.from_item, ${BOARD_ORDER}`,
		),
		repo,
	);
	for (const row of rows) {
		const origin = num(row.from_item);
		let list = out.get(origin);
		if (!list) out.set(origin, (list = []));
		list.push(num(row.seq));
	}
	return out;
}
