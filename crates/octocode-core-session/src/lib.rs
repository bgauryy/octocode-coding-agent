//! Version-3 JSONL `SessionCodec`, append-only session file I/O, redaction, and
//! single-transaction SQLite WAL `SqlitePoolStore` for `octocode-core`.

#![cfg_attr(
    not(test),
    warn(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        clippy::cast_possible_wrap
    )
)]
#![deny(clippy::print_stdout, clippy::print_stderr)]

pub mod append;
pub mod bash_result;
pub mod codec;
#[cfg(test)]
mod fixture_tests;
pub mod js_json;
pub mod redact;
pub mod secret_stream;
pub mod sqlite_mux;
pub mod trace_index;

#[cfg(test)]
mod tests {
    use crate::codec::SessionCodec;
    use crate::sqlite_mux::{AgentEventRow, AgentPresenceRow, SqlitePoolStore};
    use serde_json::json;
    use tempfile::tempdir;

    #[test]
    fn codec_deduplicates_large_snapshots() {
        let big_prompt = "System instructions. ".repeat(40);
        let mut codec = SessionCodec::new();
        let first = codec.encode_record(&json!({
            "type": "message",
            "id": "s1",
            "parentId": null,
            "timestamp": "2026-12-01T00:00:00.000Z",
            "message": { "role": "system", "content": big_prompt }
        }));
        let second = codec.encode_record(&json!({
            "type": "message",
            "id": "s2",
            "parentId": "s1",
            "timestamp": "2026-12-01T00:00:01.000Z",
            "message": { "role": "system", "content": big_prompt }
        }));
        assert!(second["message"]["content"]["$ref"].is_string());

        let mut decode_codec = SessionCodec::new();
        let _ = decode_codec.decode_record(&first);
        let restored = decode_codec.decode_record(&second);
        assert_eq!(restored["message"]["content"], big_prompt);
    }

    #[test]
    fn sqlite_wal_store_flushes_100_agents_in_single_transaction() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("workspaces.db");
        let mut store = SqlitePoolStore::open(&db_path).unwrap();

        let presence: Vec<AgentPresenceRow> = (0..100)
            .map(|i| AgentPresenceRow {
                agent_id: format!("agent-{i:03}"),
                run_id: format!("run-{i:03}"),
                role: "researcher".to_owned(),
                status: "running".to_owned(),
                phase: "responding".to_owned(),
                requests: 2,
                total_tokens: 1_500,
                updated_at_ms: 1_700_000_000_000,
            })
            .collect();
        let events: Vec<AgentEventRow> = (0..100)
            .map(|i| AgentEventRow {
                run_id: format!("run-{i:03}"),
                agent_id: format!("agent-{i:03}"),
                kind: "tool_start".to_owned(),
                detail: "read Cargo.toml".to_owned(),
                created_at_ms: 1_700_000_000_000,
            })
            .collect();

        store.flush_batch(&presence, &events).unwrap();
        assert_eq!(store.flushed_batches(), 1);
        let rows = store.list_presence().unwrap();
        assert_eq!(rows.len(), 100);
        assert_eq!(rows[0].agent_id, "agent-000");
        assert_eq!(rows[99].agent_id, "agent-099");
    }

    #[test]
    fn codec_encodes_deeply_nested_records_within_the_depth_limit() {
        // Deeply nested JSON (>300 levels) must not stack-overflow SessionCodec
        let mut deep = json!("leaf");
        for _ in 0..320 {
            deep = json!({ "nested": deep });
        }
        let mut codec = SessionCodec::new();
        let encoded_line = codec
            .encode_record_line(&json!({
                "type": "custom",
                "id": "d1",
                "parentId": null,
                "timestamp": "2026-12-01T00:00:00.000Z",
                "customType": "deep",
                "data": deep
            }))
            .unwrap();
        assert!(!crate::codec::json_exceeds_depth(
            &encoded_line,
            crate::codec::MAX_JSON_DEPTH
        ));
        // Safely drop `deep` without overflowing test thread stack
        let mut cursor = deep;
        while let Some(inner) = cursor.as_object_mut().and_then(|m| m.remove("nested")) {
            cursor = inner;
        }
    }
}
