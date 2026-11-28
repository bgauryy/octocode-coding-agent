/**
 * `pressure_episodes` (`queries/pressure-episodes.ts`): one row per (workspace, rule, key) with the state of the latest
 * episode of a pressure rule, so sessions that read the same data fire a rule once. Created on first use with IF NOT
 * EXISTS (`ensure`), not in a version step: the table is rebuildable and only the monitor reads it.
 */
export const PRESSURE_EPISODES_SCHEMA = `
CREATE TABLE IF NOT EXISTS pressure_episodes (
  workspace_id TEXT NOT NULL, rule TEXT NOT NULL, key TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('open','closed')),
  opened_at INTEGER NOT NULL, closed_at INTEGER, fired_at INTEGER, fires INTEGER NOT NULL DEFAULT 0,
  escalated_at INTEGER, value REAL NOT NULL, acted INTEGER NOT NULL DEFAULT 0, sample TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL, PRIMARY KEY (workspace_id, rule, key)) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS pressure_episodes_updated ON pressure_episodes(updated_at);
`;
