import type { DatabaseSync } from "node:sqlite";

/**
 * `sessions.activity` (`queries/sessions.ts` `setActivity`): the last light tone of a live session (the contracts'
 * `ACTIVITY_TONES`), written by the process that has it open when the tone changes, `idle` at its start and cleared at
 * its end. NULL: no light known (the session is not open, or an older Octocode has it open). Readers trust it only
 * while the row's pid is alive.
 */
export const SESSION_ACTIVITY_COLUMN =
	"activity TEXT CHECK(activity IS NULL OR activity IN ('working','waiting','error','idle'))";

/**
 * `sessions.activity_by`: the process that wrote `activity`, as `<pid>:<start time>` (empty when unknown). A reader
 * trusts the light only while it names the row's current process: an older Octocode's start takes the row without
 * clearing the light a crashed process left, and a reused pid has another start time.
 */
export const SESSION_ACTIVITY_BY_COLUMN = "activity_by TEXT";

/**
 * `workspaces.db_key` (machine file): the key of the workspace file holding this workspace's rows (`schema-split.ts`).
 * Set once, at the first registration or by the version-12 split, and never changed: every workspace of one repository
 * shares one key. NULL until then.
 */
export const WORKSPACE_DB_KEY_COLUMN = "db_key TEXT";

/** `backlog.size`: `quick` for an item the coordinator marked small (one `done`, lighter QA); NULL is a standard item. */
const BACKLOG_SIZE_COLUMN = "size TEXT CHECK(size IS NULL OR size IN ('quick'))";

/**
 * `backlog.qa_started_at`: when the QA review now running inside the holder's `done` began; NULL when none runs. The
 * item stays `ongoing` meanwhile: releasers read this marker (`isUnderReview`) and leave the item alone.
 */
const BACKLOG_QA_STARTED_COLUMN = "qa_started_at INTEGER";

/** `backlog.qa_round`: how many reviews started during the current claim; a new claim clears it. NULL: none yet. */
const BACKLOG_QA_ROUND_COLUMN = "qa_round INTEGER";

/** `backlog.qa_verdict`: the last review's verdict during the current claim; NULL when none gave one. */
const BACKLOG_QA_VERDICT_COLUMN = "qa_verdict TEXT";

/** A nullable column added to a table after its file's schema version shipped. */
export interface AddedColumn {
	table: string;
	column: string;
	definition: string;
}

/**
 * `memories.read_count`: how often the model read the whole note (`get`), as `use_count` counts every time it was
 * handed over, recall included. A note recalled often and never read ranks lower.
 */
const MEMORY_READ_COUNT_COLUMN = "read_count INTEGER NOT NULL DEFAULT 0";

/**
 * Columns added to `backlog`, `memories` and `edits` after both file kinds' versions shipped. They only add (nullable, no rewrite), so builds
 * that predate them read and write the file as before; `prepareSchema` adds any that a current file lacks at open, and
 * `SCHEMA` creates them in a new file.
 */
export const BACKLOG_ADDED_COLUMNS: readonly AddedColumn[] = [
	{ table: "backlog_tasks", column: "callbacks", definition: "callbacks TEXT" },
	{ table: "backlog", column: "size", definition: BACKLOG_SIZE_COLUMN },
	{ table: "backlog", column: "qa_started_at", definition: BACKLOG_QA_STARTED_COLUMN },
	{ table: "backlog", column: "qa_round", definition: BACKLOG_QA_ROUND_COLUMN },
	{ table: "backlog", column: "qa_verdict", definition: BACKLOG_QA_VERDICT_COLUMN },
	{ table: "memories", column: "read_count", definition: MEMORY_READ_COUNT_COLUMN },
	{ table: "edits", column: "reason", definition: "reason TEXT" },
	{ table: "edits", column: "main_goal", definition: "main_goal TEXT" },
	{ table: "edits", column: "item", definition: "item TEXT" },
	{ table: "edits", column: "session", definition: "session TEXT" },
	{ table: "edits", column: "added", definition: "added INTEGER" },
	{ table: "edits", column: "removed", definition: "removed INTEGER" },
];

/** The listed columns whose table exists and lacks them: what `addColumns` would add. */
export function missingColumns(db: DatabaseSync, added: readonly AddedColumn[]): AddedColumn[] {
	return added.filter(
		({ table, column }) =>
			db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table) !== undefined &&
			db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, column) === undefined,
	);
}

/** Columns added to a table of the version-10 file after it shipped: `SCHEMA` creates them, its upgrade adds them. */
const ADDED_COLUMNS: ReadonlyArray<{ table: string; column: string; definition: string }> = [
	{ table: "sessions", column: "activity", definition: SESSION_ACTIVITY_COLUMN },
	{ table: "sessions", column: "activity_by", definition: SESSION_ACTIVITY_BY_COLUMN },
];

/**
 * Gives a version-10 file the columns it lacks, inside its upgrade transaction: an `ALTER TABLE … ADD COLUMN` (nullable,
 * so existing rows need no rewrite) for each column the catalog does not list yet.
 */
export function addMissingColumns(db: DatabaseSync): void {
	for (const { table, column, definition } of ADDED_COLUMNS) addColumn(db, table, column, definition);
}

/** `ALTER TABLE … ADD COLUMN` unless the table already has `column`. */
export function addColumn(db: DatabaseSync, table: string, column: string, definition: string): void {
	if (db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, column)) return;
	db.exec(`ALTER TABLE ${table} ADD COLUMN ${definition}`);
}
