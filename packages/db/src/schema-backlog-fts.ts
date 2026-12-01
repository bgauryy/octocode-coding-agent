/**
 * The full-text index over backlog items (`queries/backlog-search.ts`): one row per item, `rowid` = `backlog.id`, in
 * the columns of `BACKLOG_FTS_COLUMNS`. Everything an item says is searchable: its fields, the paths and links of its
 * evidence, every note (state changes are notes of kind `change`), every comment, and each completion's summary,
 * lesson, verification and files. Triggers on the item and on the tables that feed it re-file the item's row, so the
 * index needs no writer of its own. The unicode61 tokenizer splits paths and identifiers at `/ . - _`, so a file name,
 * a folder or a whole path is a phrase of tokens.
 */

/** The index columns in order; `queries/backlog-search.ts` weights and reads them by this order. */
export const BACKLOG_FTS_COLUMNS = [
	"title",
	"goal",
	"body",
	"why",
	"plan",
	"evidence",
	"paths",
	"notes",
	"completions",
] as const;

const COLUMN_LIST = BACKLOG_FTS_COLUMNS.join(", ");

/** The rows the index files for the items `where` selects (one per item). Mirrored note comments (`note_id IS NOT NULL`) are skipped so notes are not indexed twice. */
const ITEM_ROW = (where: string) => `SELECT b.id, b.title, b.goal, b.body, b.why, b.plan,
  b.evidence || ' ' || COALESCE((SELECT group_concat(COALESCE(json_extract(l.target, '$.path'), '') || ' ' || COALESCE(json_extract(l.target, '$.url'), ''), ' ') FROM backlog_links l WHERE l.item = b.id), ''),
  b.paths,
  COALESCE((SELECT group_concat(n.text, char(10)) FROM backlog_notes n WHERE n.item = b.id), '') || ' ' || COALESCE((SELECT group_concat(c.text, char(10)) FROM backlog_comments c WHERE c.item = b.id AND c.note_id IS NULL), ''),
  COALESCE((SELECT group_concat(COALESCE(json_extract(p.payload, '$.summary'), '') || ' ' || COALESCE(json_extract(p.payload, '$.lesson'), '') || ' ' || COALESCE(json_extract(p.payload, '$.verification.summary'), '') || ' ' || COALESCE((SELECT group_concat(json_extract(f.value, '$.path'), ' ') FROM json_each(p.payload, '$.files') f), ''), char(10)) FROM backlog_completions p WHERE p.item = b.id), '')
  FROM backlog b ${where}`;

const refile = (id: string) =>
	`DELETE FROM backlog_fts WHERE rowid = ${id};\n  INSERT INTO backlog_fts(rowid, ${COLUMN_LIST}) ${ITEM_ROW(`WHERE b.id = ${id}`)};`;

/** A trigger that re-files the item `id` after `event` on `table`. */
const trigger = (name: string, event: string, table: string, id: string, when = "") =>
	`CREATE TRIGGER IF NOT EXISTS backlog_fts_${name} AFTER ${event} ON ${table}${when ? ` WHEN ${when}` : ""} BEGIN\n  ${refile(id)}\nEND;`;

/** All synchronization triggers of `backlog_fts`; note-mirrored comments (`note_id IS NOT NULL`) are already covered by `backlog_notes` triggers. */
export const BACKLOG_FTS_TRIGGERS = [
	trigger("item_insert", "INSERT", "backlog", "new.id"),
	trigger("item_update", "UPDATE OF title, goal, body, why, plan, evidence, paths", "backlog", "new.id"),
	`CREATE TRIGGER IF NOT EXISTS backlog_fts_item_delete AFTER DELETE ON backlog BEGIN\n  DELETE FROM backlog_fts WHERE rowid = old.id;\nEND;`,
	...["notes", "completions", "links"].flatMap((part) => {
		const table = `backlog_${part}`;
		return [
			trigger(`${part}_insert`, "INSERT", table, "new.item"),
			trigger(`${part}_update`, "UPDATE", table, "new.item"),
			trigger(`${part}_delete`, "DELETE", table, "old.item"),
		];
	}),
	trigger("comments_insert", "INSERT", "backlog_comments", "new.item", "new.note_id IS NULL"),
	trigger("comments_update", "UPDATE", "backlog_comments", "new.item", "new.note_id IS NULL"),
	trigger("comments_delete", "DELETE", "backlog_comments", "old.item", "old.note_id IS NULL"),
].join("\n");

/** Drops every `backlog_fts_*` trigger before replacing outdated trigger definitions on an existing database. */
export const DROP_BACKLOG_FTS_TRIGGERS = [
	"item_insert",
	"item_update",
	"item_delete",
	...["notes", "comments", "completions", "links"].flatMap((part) => [
		`${part}_insert`,
		`${part}_update`,
		`${part}_delete`,
	]),
]
	.map((name) => `DROP TRIGGER IF EXISTS backlog_fts_${name};`)
	.join("\n");

/** The index table and its triggers; also the DDL an older file gets on its first search. */
export const BACKLOG_FTS_SCHEMA = `
CREATE VIRTUAL TABLE IF NOT EXISTS backlog_fts USING fts5(${COLUMN_LIST}, tokenize='porter unicode61 remove_diacritics 2');
${BACKLOG_FTS_TRIGGERS}
`;

/** Files every existing item into an empty index. */
export const BACKLOG_FTS_FILL = `INSERT INTO backlog_fts(rowid, ${COLUMN_LIST}) ${ITEM_ROW("")};`;
