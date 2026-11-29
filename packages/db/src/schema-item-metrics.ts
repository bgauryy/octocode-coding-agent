/**
 * Per-item metrics in the file holding the board (`queries/item-metrics.ts`). Both are created on first use with IF NOT
 * EXISTS (`ensure`), not in a version step: they only add, so older builds keep reading the file.
 *
 * `item_usage`: model spend booked to a backlog item when each request was recorded, one row per (workspace, item, task,
 * session, basis, held). `item_seq`/`task_seq` are the item's and task's numbers (0: none), so a row outlives agent-run
 * retention and needs no foreign key. `basis` says how the request was booked: `task` (the session's ongoing task),
 * `child` (the item a child was started for), `held` (the one item the session held), `run` (a deleted agent run's
 * totals, folded in by retention), or `unattributed` (item 0; `held` lists the refs the session held then, `B3,B7`).
 * `active_ms` is an estimate: each request adds the gap since the session's previous one, capped.
 *
 * `backlog_state_spans`: the states and holders an item went through, one row per span (`to_at` NULL: the current one),
 * written by triggers on `backlog`, never by hand; deleted with the item.
 */
export const ITEM_USAGE_SCHEMA = `
CREATE TABLE IF NOT EXISTS item_usage (
  workspace_id TEXT NOT NULL, item_seq INTEGER NOT NULL, task_seq INTEGER NOT NULL, session_id TEXT NOT NULL,
  basis TEXT NOT NULL, held TEXT NOT NULL DEFAULT '', agent_id TEXT,
  requests INTEGER NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL, cache_read INTEGER NOT NULL,
  cache_write INTEGER NOT NULL, cost REAL NOT NULL, unpriced INTEGER NOT NULL, active_ms INTEGER NOT NULL DEFAULT 0,
  first_at INTEGER NOT NULL, last_at INTEGER NOT NULL,
  PRIMARY KEY(workspace_id, item_seq, task_seq, session_id, basis, held)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS item_usage_session ON item_usage(workspace_id, session_id);
`;

export const STATE_SPANS_TABLE = `
CREATE TABLE IF NOT EXISTS backlog_state_spans (
  item_id INTEGER NOT NULL REFERENCES backlog(id) ON DELETE CASCADE, state TEXT NOT NULL, assignee TEXT,
  from_at INTEGER NOT NULL, to_at INTEGER);
CREATE INDEX IF NOT EXISTS backlog_state_spans_item ON backlog_state_spans(item_id, from_at);
`;

/** The triggers that keep `backlog_state_spans`; recreated per connection, so a rebuilt `backlog` table gets them back. */
export const STATE_SPANS_TRIGGERS = `
CREATE TRIGGER IF NOT EXISTS backlog_state_spans_insert AFTER INSERT ON backlog BEGIN
 INSERT INTO backlog_state_spans(item_id, state, assignee, from_at) VALUES (NEW.id, NEW.state, NEW.assignee, NEW.created_at);
END;
CREATE TRIGGER IF NOT EXISTS backlog_state_spans_update AFTER UPDATE OF state, assignee ON backlog
 WHEN OLD.state IS NOT NEW.state OR OLD.assignee IS NOT NEW.assignee BEGIN
 UPDATE backlog_state_spans SET to_at = NEW.updated_at WHERE item_id = NEW.id AND to_at IS NULL;
 INSERT INTO backlog_state_spans(item_id, state, assignee, from_at) VALUES (NEW.id, NEW.state, NEW.assignee, NEW.updated_at);
END;
`;
