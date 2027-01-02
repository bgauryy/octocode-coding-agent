/**
 * `sessions.activity` (`queries/sessions.ts` `setActivity`): the last light tone of a live session (the contracts'
 * `ACTIVITY_TONES`), written by the process that has it open when the tone changes, `idle` at its start and cleared at
 * its end. NULL: no light known (the session is not open). Readers trust it only while the row's pid is alive.
 */
export const SESSION_ACTIVITY_COLUMN =
	"activity TEXT CHECK(activity IS NULL OR activity IN ('working','waiting','error','idle'))";

/**
 * `sessions.activity_by`: the process that wrote `activity`, as `<pid>:<start time>` (empty when unknown). A reader
 * trusts the light only while it names the row's current process: a reused pid has another start time.
 */
export const SESSION_ACTIVITY_BY_COLUMN = "activity_by TEXT";

/**
 * `workspaces.db_key` (machine file): the key of the workspace file holding this workspace's rows (`schema-split.ts`).
 * Set once, at the first registration or by the split, and never changed: every workspace of one repository shares one
 * key. NULL until then.
 */
export const WORKSPACE_DB_KEY_COLUMN = "db_key TEXT";
