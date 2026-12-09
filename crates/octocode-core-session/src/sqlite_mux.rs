//! Single-writer SQLite WAL batch store (`PoolTeamMux` in Rust) coalescing
//! 100+ concurrent agent presence, telemetry, and event updates into a single
//! `BEGIN IMMEDIATE ... COMMIT` transaction (`busy_timeout = 50ms`, zero `SQLITE_BUSY`).

use rusqlite::{Connection, TransactionBehavior, params};
use std::path::Path;
use std::time::Duration;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AgentPresenceRow {
    pub agent_id: String,
    pub run_id: String,
    pub role: String,
    pub status: String,
    pub phase: String,
    pub requests: u32,
    pub total_tokens: u64,
    pub updated_at_ms: i64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AgentEventRow {
    pub run_id: String,
    pub agent_id: String,
    pub kind: String,
    pub detail: String,
    pub created_at_ms: i64,
}

/// WAL-mode SQLite coordinator store flushing 1..=256 agent updates per transaction.
pub struct SqlitePoolStore {
    conn: Connection,
    flushed_batches: u64,
}

impl SqlitePoolStore {
    pub fn open(db_path: &Path) -> Result<Self, String> {
        if let Some(parent) = db_path.parent()
            && !parent.as_os_str().is_empty()
        {
            std::fs::create_dir_all(parent).map_err(|err| {
                format!(
                    "Failed creating SQLite directory {}: {err}",
                    parent.display()
                )
            })?;
        }
        let conn = Connection::open(db_path)
            .map_err(|err| format!("Failed opening SQLite {}: {err}", db_path.display()))?;
        Self::configure(conn)
    }

    pub fn open_in_memory() -> Result<Self, String> {
        let conn = Connection::open_in_memory()
            .map_err(|err| format!("Failed opening in-memory SQLite: {err}"))?;
        Self::configure(conn)
    }

    fn configure(conn: Connection) -> Result<Self, String> {
        conn.busy_timeout(Duration::from_millis(50))
            .map_err(|err| format!("Failed setting SQLite busy_timeout: {err}"))?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA temp_store = MEMORY;
             PRAGMA journal_size_limit = 67108864;
             PRAGMA foreign_keys = ON;
             CREATE TABLE IF NOT EXISTS pool_agent_presence (
                 agent_id TEXT PRIMARY KEY,
                 run_id TEXT NOT NULL,
                 role TEXT NOT NULL,
                 status TEXT NOT NULL,
                 phase TEXT NOT NULL,
                 requests INTEGER NOT NULL DEFAULT 0,
                 total_tokens INTEGER NOT NULL DEFAULT 0,
                 updated_at_ms INTEGER NOT NULL
             );
             CREATE TABLE IF NOT EXISTS pool_agent_events (
                 id INTEGER PRIMARY KEY AUTOINCREMENT,
                 run_id TEXT NOT NULL,
                 agent_id TEXT NOT NULL,
                 kind TEXT NOT NULL,
                 detail TEXT NOT NULL,
                 created_at_ms INTEGER NOT NULL
             );
             CREATE INDEX IF NOT EXISTS idx_pool_events_run ON pool_agent_events(run_id);",
        )
        .map_err(|err| format!("Failed initializing SQLite pool schema: {err}"))?;
        Ok(Self {
            conn,
            flushed_batches: 0,
        })
    }

    #[must_use]
    pub const fn flushed_batches(&self) -> u64 {
        self.flushed_batches
    }

    /// Flush an arbitrary batch of presence upserts and run events inside ONE
    /// `BEGIN IMMEDIATE` transaction (`<= 1` write lock acquisition per tick).
    pub fn flush_batch(
        &mut self,
        presence: &[AgentPresenceRow],
        events: &[AgentEventRow],
    ) -> Result<(), String> {
        if presence.is_empty() && events.is_empty() {
            return Ok(());
        }
        let tx = self
            .conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|err| format!("Failed starting IMMEDIATE transaction: {err}"))?;

        {
            let mut upsert = tx
                .prepare_cached(
                    "INSERT INTO pool_agent_presence
                        (agent_id, run_id, role, status, phase, requests, total_tokens, updated_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                     ON CONFLICT(agent_id) DO UPDATE SET
                        run_id = excluded.run_id,
                        role = excluded.role,
                        status = excluded.status,
                        phase = excluded.phase,
                        requests = excluded.requests,
                        total_tokens = excluded.total_tokens,
                        updated_at_ms = excluded.updated_at_ms",
                )
                .map_err(|err| format!("Failed preparing presence upsert: {err}"))?;

            for row in presence {
                let tokens_i64 = i64::try_from(row.total_tokens).unwrap_or(i64::MAX);
                upsert
                    .execute(params![
                        row.agent_id,
                        row.run_id,
                        row.role,
                        row.status,
                        row.phase,
                        row.requests,
                        tokens_i64,
                        row.updated_at_ms,
                    ])
                    .map_err(|err| {
                        format!("Failed upserting presence for {}: {err}", row.agent_id)
                    })?;
            }
        }

        {
            let mut insert_ev = tx
                .prepare_cached(
                    "INSERT INTO pool_agent_events (run_id, agent_id, kind, detail, created_at_ms)
                     VALUES (?1, ?2, ?3, ?4, ?5)",
                )
                .map_err(|err| format!("Failed preparing event insert: {err}"))?;
            for ev in events {
                insert_ev
                    .execute(params![
                        ev.run_id,
                        ev.agent_id,
                        ev.kind,
                        ev.detail,
                        ev.created_at_ms,
                    ])
                    .map_err(|err| format!("Failed inserting event for {}: {err}", ev.run_id))?;
            }
        }

        tx.commit()
            .map_err(|err| format!("Failed committing SQLite batch: {err}"))?;
        self.flushed_batches = self.flushed_batches.saturating_add(1);
        Ok(())
    }

    pub fn list_presence(&self) -> Result<Vec<AgentPresenceRow>, String> {
        let mut stmt = self
            .conn
            .prepare_cached(
                "SELECT agent_id, run_id, role, status, phase, requests, total_tokens, updated_at_ms
                 FROM pool_agent_presence
                 ORDER BY agent_id ASC",
            )
            .map_err(|err| format!("Failed preparing presence query: {err}"))?;
        let mapped = stmt
            .query_map([], |row| {
                let raw_tokens: i64 = row.get(6)?;
                Ok(AgentPresenceRow {
                    agent_id: row.get(0)?,
                    run_id: row.get(1)?,
                    role: row.get(2)?,
                    status: row.get(3)?,
                    phase: row.get(4)?,
                    requests: row.get(5)?,
                    total_tokens: u64::try_from(raw_tokens).unwrap_or(0),
                    updated_at_ms: row.get(7)?,
                })
            })
            .map_err(|err| format!("Failed querying presence rows: {err}"))?;

        let mut rows = Vec::new();
        for item in mapped {
            rows.push(item.map_err(|err| format!("Failed decoding presence row: {err}"))?);
        }
        Ok(rows)
    }
}
