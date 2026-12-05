import type { ItemType } from "@octocodeai/octocode-contracts/backlogs";
import type { NoteKind } from "@octocodeai/octocode-contracts/snapshot";
import type { DatabaseSync } from "node:sqlite";
import { allRows, num } from "../rows.ts";
import { keptStatement } from "../statements.ts";

// Item rows and listings (one item, an origin's derived items, filtered pages) live beside this module.
export * from "./backlog-items.ts";
// Bulk repository-wide board queries for `backlogSnapshot`.
export * from "./backlog-board.ts";
// Word and path search over item text, notes and completions: the index, match expressions and snippets.
export * from "./backlog-search.ts";
// The task source: one-read snapshot with a cursor, and the audit rows after it.
export * from "./backlog-changes.ts";

/** Only the reference number and title of every workspace item, including done and closed items. */
export function itemTitles(db: DatabaseSync, repo: string): Array<{ seq: number; title: string }> {
	return allRows<{ seq: number; title: string }>(
		keptStatement(db, "SELECT seq, title FROM backlog WHERE workspace_id = ?"),
		repo,
	);
}

/** Completed items whose latest completion owes QA, oldest first; historical mentions are not review debt. */
export function owedReviewSeqs(db: DatabaseSync, repo: string): number[] {
	return allRows<{ seq: number }>(
		keptStatement(
			db,
			`SELECT b.seq FROM backlog b
			WHERE b.workspace_id = ? AND b.state = 'done' AND b.closed IS NULL
			AND (SELECT json_extract(c.payload, '$.qa') FROM backlog_completions c WHERE c.item = b.id ORDER BY c.id DESC LIMIT 1) = 'owed'
			ORDER BY COALESCE(b.done_at, 0), b.id`,
		),
		repo,
	).map((row) => num(row.seq));
}

/** Todo items untouched since a matching release note, with the version needed to restore each claim safely. */
export function releasedItems(
	db: DatabaseSync,
	repo: string,
	note: string,
	prefix: string,
): Array<{ seq: number; version: number }> {
	return allRows<{ seq: number; version: number }>(
		keptStatement(
			db,
			`SELECT b.seq, b.version FROM backlog b
			JOIN backlog_notes n ON n.id = (SELECT id FROM backlog_notes WHERE item = b.id ORDER BY at DESC, id DESC LIMIT 1)
			WHERE b.workspace_id = ? AND b.state = 'todo' AND n.at = b.updated_at
			AND (n.text = ? OR substr(n.text, 1, length(?)) = ?)
			ORDER BY b.updated_at DESC, b.seq DESC`,
		),
		repo,
		note,
		prefix,
		prefix,
	);
}

/** Every item's row id, type, state, whether it is closed and its parent's row id: the least the counts need (an epic's state comes from its children). */
export function countHeads(
	db: DatabaseSync,
	repo: string,
): Array<{ id: number; type: string; state: string; closed: number; parent_id: number | null }> {
	return allRows<{ id: number; type: string; state: string; closed: number; parent_id: number | null }>(
		keptStatement(
			db,
			"SELECT id, type, state, closed IS NOT NULL AS closed, parent_id FROM backlog WHERE workspace_id = ?",
		),
		repo,
	);
}

/** The newest `limit` notes after skipping `offset` of them, newest first. */
export function notesPage(
	db: DatabaseSync,
	rowId: number,
	limit: number,
	offset: number,
	kind?: NoteKind,
): Array<{ at: number; author: string; kind: string; text: string }> {
	return allRows<{ at: number; author: string; kind: string; text: string }>(
		db.prepare(
			`SELECT at, author, kind, text FROM backlog_notes WHERE item = ?${kind ? " AND kind = ?" : ""} ORDER BY at DESC, id DESC LIMIT ? OFFSET ?`,
		),
		rowId,
		...(kind ? [kind] : []),
		limit,
		offset,
	);
}

export function noteCount(db: DatabaseSync, rowId: number, kind?: NoteKind): number {
	return num(
		(
			db
				.prepare(`SELECT COUNT(*) AS n FROM backlog_notes WHERE item = ?${kind ? " AND kind = ?" : ""}`)
				.get(rowId, ...(kind ? [kind] : [])) as { n: number }
		).n,
	);
}

/** An item's comments, oldest first. */
export function commentsOf(
	db: DatabaseSync,
	rowId: number,
): Array<{ id: number; at: number; author: string; text: string }> {
	return allRows<{ id: number; at: number; author: string; text: string }>(
		keptStatement(db, "SELECT id, at, author, text FROM backlog_comments WHERE item = ? ORDER BY id"),
		rowId,
	);
}

/** The newest audit rows first, `limit` of them; `ref` narrows to one item, `before` to ids below it. */
export function auditRows(
	db: DatabaseSync,
	repo: string,
	ref: string | undefined,
	before: number | undefined,
	limit: number,
): Array<Record<string, string | number | null>> {
	return db
		.prepare(
			"SELECT * FROM backlog_audits WHERE workspace_id = ? AND (? IS NULL OR backlog_id = ?) AND (? IS NULL OR id < ?) ORDER BY id DESC LIMIT ?",
		)
		.all(repo, ref ?? null, ref ?? null, before ?? null, before ?? null, limit) as Array<
		Record<string, string | number | null>
	>;
}

/** An item's type, parent number and JSON-encoded links and completions, as `entityRows` returns them. */
export interface EntityRow {
	id: number;
	type: ItemType;
	parent_seq: number | null;
	links: string;
	completions: string;
}

/** The entity data of several items in one statement, each relation in its stored order. */
export function entityRows(db: DatabaseSync, repo: string, rowIds: readonly number[]): EntityRow[] {
	return allRows<EntityRow>(
		keptStatement(
			db,
			`
		SELECT b.id, b.type, p.seq AS parent_seq,
			(SELECT json_group_array(json_object('relation', relation, 'target', target)) FROM
				(SELECT relation, target FROM backlog_links WHERE item = b.id ORDER BY rowid)) AS links,
			(SELECT json_group_array(json_object('id', id, 'payload', payload)) FROM
				(SELECT id, payload FROM backlog_completions WHERE item = b.id ORDER BY id)) AS completions
		FROM backlog b LEFT JOIN backlog p ON p.id = b.parent_id AND p.workspace_id = ?
		WHERE b.id IN (SELECT value FROM json_each(?))
	`,
		),
		repo,
		JSON.stringify(rowIds),
	);
}

export function setParent(db: DatabaseSync, rowId: number, parentRowId: number | null): void {
	db.prepare("UPDATE backlog SET parent_id = ? WHERE id = ?").run(parentRowId, rowId);
}

/** A parent (`parent`, its row id or null for none) and type to write; an absent one keeps the stored value. */
export interface EntityColumns {
	parent?: { rowId: number | null };
	type?: string;
}

/** Writes a new item's parent and type in one statement (an update writes them with `saveItem`). */
export function setEntityColumns(db: DatabaseSync, rowId: number, c: EntityColumns): void {
	db.prepare(
		"UPDATE backlog SET parent_id = CASE WHEN ? THEN ? ELSE parent_id END, type = COALESCE(?, type) WHERE id = ?",
	).run(c.parent ? 1 : 0, c.parent?.rowId ?? null, c.type ?? null, rowId);
}

/** The states of the items whose parent is the item `rowId` (an epic's children), in no particular order. */
export function childStates(db: DatabaseSync, rowId: number): string[] {
	return allRows<{ state: string }>(keptStatement(db, "SELECT state FROM backlog WHERE parent_id = ?"), rowId).map(
		(row) => row.state,
	);
}

/** Drops an item's dependency links (`dependsOn`) or all its other links. */
export function clearLinks(db: DatabaseSync, rowId: number, dependsOn: boolean): void {
	db.prepare(`DELETE FROM backlog_links WHERE item = ? AND relation ${dependsOn ? "=" : "!="} 'depends_on'`).run(rowId);
}

/** Adds a link of `relation` with its JSON `target`; an existing identical link stays as it is. */
export function addLink(db: DatabaseSync, rowId: number, relation: string, target: string): void {
	db.prepare("INSERT OR IGNORE INTO backlog_links VALUES (?, ?, ?)").run(rowId, relation, target);
}

export function addCompletion(db: DatabaseSync, rowId: number, operationKey: string, payload: string): void {
	db.prepare("INSERT INTO backlog_completions (item, operation_key, payload) VALUES (?, ?, ?)").run(
		rowId,
		operationKey,
		payload,
	);
}

export function addNote(db: DatabaseSync, rowId: number, at: number, author: string, kind: string, text: string): void {
	db.prepare("INSERT INTO backlog_notes (item, at, author, kind, text) VALUES (?, ?, ?, ?, ?)").run(
		rowId,
		at,
		author,
		kind,
		text,
	);
}

/** The highest item number in the repository, or 0 when it has none. */
export function maxSeq(db: DatabaseSync, repo: string): number {
	const row = db.prepare("SELECT MAX(seq) AS n FROM backlog WHERE workspace_id = ?").get(repo) as { n: number | null };
	return row.n ?? 0;
}

/** The stored fields of a new item; it starts unassigned and unstarted. */
export interface NewItem {
	repo: string;
	seq: number;
	title: string;
	goal: string;
	body: string;
	paths: string;
	why: string;
	evidence: string;
	plan: string;
	state: string;
	priority: number;
	tags: string;
	createdBy: string;
	sourceSession: string | null;
	at: number;
	fromItem: number | null;
	/** The item type; a database made before the rename defaults the column to `task`, so it is always written. */
	type: string;
	/** `quick`, or null for a standard item. */
	size?: string | null;
}

export function insertItem(db: DatabaseSync, item: NewItem): void {
	db.prepare(
		`INSERT INTO backlog (workspace_id, seq, title, goal, body, paths, why, evidence, plan, state, priority, tags, assignee, created_by, source_session, created_at, updated_at, started_at, done_at, from_item, type, size)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
	).run(
		item.repo,
		item.seq,
		item.title,
		item.goal,
		item.body,
		item.paths,
		item.why,
		item.evidence,
		item.plan,
		item.state,
		item.priority,
		item.tags,
		item.createdBy,
		item.sourceSession,
		item.at,
		item.at,
		null,
		null,
		item.fromItem,
		item.type,
		item.size ?? null,
	);
}

/** The fields an update rewrites (parent and type only when given); the version goes up by one. */
export interface ItemChanges extends EntityColumns {
	title: string;
	goal: string;
	body: string;
	paths: string;
	why: string;
	evidence: string;
	plan: string;
	state: string;
	priority: number;
	tags: string;
	assignee: string | null;
	at: number;
	startedAt: number | null;
	doneAt: number | null;
	fromItem: number | null;
	/** The JSON of a closed item (it is `done` underneath), else null: reopening clears it. */
	closed: string | null;
	/** `quick`, or null for a standard item; undefined keeps the stored size. */
	size?: string | null;
}

/**
 * Rewrites an item and raises its version. A new claim (another `started_at`) starts the QA rounds over: the rounds and
 * the last verdict belong to one claim.
 */
export function saveItem(db: DatabaseSync, rowId: number, c: ItemChanges): void {
	db.prepare(
		`UPDATE backlog SET qa_round = CASE WHEN started_at IS ?1 THEN qa_round END, qa_verdict = CASE WHEN started_at IS ?1 THEN qa_verdict END,
			title = ?2, goal = ?3, body = ?4, paths = ?5, why = ?6, evidence = ?7, plan = ?8, state = ?9, priority = ?10, tags = ?11, assignee = ?12, updated_at = ?13, started_at = ?1, done_at = ?14, from_item = ?15, closed = ?16, parent_id = CASE WHEN ?17 THEN ?18 ELSE parent_id END, type = COALESCE(?19, type), size = CASE WHEN ?20 THEN ?21 ELSE size END, version = version + 1 WHERE id = ?22`,
	).run(
		c.startedAt,
		c.title,
		c.goal,
		c.body,
		c.paths,
		c.why,
		c.evidence,
		c.plan,
		c.state,
		c.priority,
		c.tags,
		c.assignee,
		c.at,
		c.doneAt,
		c.fromItem,
		c.closed,
		c.parent ? 1 : 0,
		c.parent?.rowId ?? null,
		c.type ?? null,
		c.size === undefined ? 0 : 1,
		c.size ?? null,
		rowId,
	);
}

/**
 * Marks the start of a QA review of one item and returns its round in the current claim. Neither its version nor
 * `updated_at` moves: the holder's copy stays current and the review is not an edit. The audit passes over it.
 */
export function startReview(db: DatabaseSync, rowId: number, at: number): number {
	const row = db
		.prepare(
			"UPDATE backlog SET qa_started_at = ?, qa_round = COALESCE(qa_round, 0) + 1 WHERE id = ? RETURNING qa_round",
		)
		.get(at, rowId) as { qa_round: number } | undefined;
	return row?.qa_round ?? 0;
}

/** Ends the review marker of one item; `verdict` records the answer, null (no verdict: skipped, unavailable, aborted) keeps the last. */
export function endReview(db: DatabaseSync, rowId: number, verdict: string | null): void {
	db.prepare("UPDATE backlog SET qa_started_at = NULL, qa_verdict = COALESCE(?, qa_verdict) WHERE id = ?").run(
		verdict,
		rowId,
	);
}

/** Every item's row id, workspace and evidence text, for the items that have any, in row order. */
export function evidenceRows(db: DatabaseSync): Array<{ id: number; workspace_id: string; evidence: string }> {
	return allRows<{ id: number; workspace_id: string; evidence: string }>(
		db.prepare("SELECT id, workspace_id, evidence FROM backlog WHERE evidence != '' ORDER BY id"),
	);
}

/** Sets one item's evidence text and nothing else: not its version or `updated_at`, since no one edited the item. */
export function setEvidence(db: DatabaseSync, rowId: number, evidence: string): void {
	db.prepare("UPDATE backlog SET evidence = ? WHERE id = ?").run(evidence, rowId);
}

/**
 * Sets one item's manual `rank` and nothing else: not its version, so a copy read before the move still writes, and not
 * `updated_at`, so ordering a card is neither an edit, a state change nor fresh activity. The audit still records it;
 * `auditAfter` passes over such rows.
 */
export function setItemRank(db: DatabaseSync, rowId: number, rank: number): void {
	db.prepare("UPDATE backlog SET rank = ? WHERE id = ?").run(rank, rowId);
}

/** Ongoing backlog items assigned to session `sessionId` in `repoKey` (most important first), for the resume brief. */
export function ongoingItems(
	db: DatabaseSync,
	repoKey: string,
	sessionId: string,
): Array<{ seq: number; title: string; goal: string; paths: string }> {
	return db
		.prepare(
			"SELECT seq, title, goal, paths FROM backlog WHERE workspace_id = ? AND state = 'ongoing' AND assignee = ? ORDER BY priority, updated_at DESC",
		)
		.all(repoKey, sessionId) as Array<{ seq: number; title: string; goal: string; paths: string }>;
}
