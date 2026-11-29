/**
 * `provider_pacing` (`queries/provider-pacing.ts`): one row per request-pacing key holding its generic-cell-rate
 * theoretical arrival time and the time its server-imposed block ends, so every Octocode process on the machine paces
 * one provider budget together. `provider_pacing_hints` holds what a response's headers taught about the key: the
 * requests-per-minute limit and the spacing that spreads the remaining requests until the reset. A table of its own, so
 * the objects stay IF NOT EXISTS ones like the others.
 */
export const PROVIDER_PACING_SCHEMA = `
CREATE TABLE IF NOT EXISTS provider_pacing (
  key TEXT PRIMARY KEY, tat INTEGER NOT NULL, blocked_until INTEGER NOT NULL, updated_at INTEGER NOT NULL) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS provider_pacing_hints (
  key TEXT PRIMARY KEY, learned_rpm INTEGER, spread_ms INTEGER NOT NULL, spread_until INTEGER NOT NULL,
  updated_at INTEGER NOT NULL) WITHOUT ROWID;
`;
