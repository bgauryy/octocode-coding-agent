//! Version-3 JSONL `SessionCodec`, `SessionWriter` / `load_session_file`, and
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

pub mod codec;
pub mod sqlite_mux;
pub mod transcript;

#[cfg(test)]
mod tests {
    use crate::codec::SessionCodec;
    use crate::sqlite_mux::{AgentEventRow, AgentPresenceRow, SqlitePoolStore};
    use crate::transcript::{SessionWriter, load_session_file};
    use octocode_core_contracts::messages::{AgentMessage, TokenUsage, ToolCall};
    use serde_json::json;
    use std::fs;
    use tempfile::tempdir;

    #[test]
    fn session_writer_redacts_secrets_deduplicates_snapshots_and_projects_compaction() {
        let dir = tempdir().unwrap();
        let mut writer = SessionWriter::open_or_create(
            dir.path(),
            "researcher-01",
            "/Users/dev/repo",
            None,
            Some("Audit sessions"),
        )
        .unwrap();

        writer
            .append_message(
                &AgentMessage::User {
                    content: "Use token sk-ant-api03-abcdefghijklmnopqrstuvwx".to_owned(),
                    timestamp: Some(1_700_000_000_001),
                },
                Some("typed"),
            )
            .unwrap();
        let kept_id = writer
            .append_message(
                &AgentMessage::Assistant {
                    text: "Inspecting files.".to_owned(),
                    thinking: Some("Plan read".to_owned()),
                    tool_calls: vec![ToolCall {
                        id: "call_1".to_owned(),
                        name: "read".to_owned(),
                        arguments: json!({ "path": "Cargo.toml" }),
                    }],
                    usage: TokenUsage {
                        input: 40,
                        output: 12,
                        cache_read: 100,
                        cache_write: 0,
                        total_tokens: 152,
                    },
                    stop_reason: "toolUse".to_owned(),
                    timestamp: Some(1_700_000_000_002),
                },
                None,
            )
            .unwrap();
        writer
            .append_compaction("Summarized initial prompt".to_owned(), kept_id, 152)
            .unwrap();
        writer.flush().unwrap();

        let disk_raw = fs::read_to_string(writer.file_path()).unwrap();
        assert!(!disk_raw.contains("abcdefghijklmnopqrstuvwx"));
        assert!(disk_raw.contains("[REDACTED]"));

        let loaded = load_session_file(writer.file_path()).unwrap();
        assert_eq!(loaded.header.id, "researcher-01");
        let projected = loaded.build_branch_messages();
        assert_eq!(projected.len(), 2);

        // Verify $ref snapshot deduplication for >512-byte system prompt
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
}
