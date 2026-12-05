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
                &AgentMessage::user("Use token sk-ant-api03-abcdefghijklmnopqrstuvwx")
                    .with_timestamp(1_700_000_000_001),
                Some("typed"),
            )
            .unwrap();
        let kept_id = writer
            .append_message(
                &AgentMessage::assistant(
                    "Inspecting files.",
                    Some("Plan read"),
                    &[ToolCall {
                        id: "call_1".to_owned(),
                        name: "read".to_owned(),
                        arguments: json!({ "path": "Cargo.toml" }),
                    }],
                    TokenUsage {
                        input: 40,
                        output: 12,
                        cache_read: 100,
                        cache_write: 0,
                        total_tokens: 152,
                    },
                    "toolUse",
                )
                .with_timestamp(1_700_000_000_002),
                None,
            )
            .unwrap();
        writer
            .append_compaction("Summarized initial prompt".to_owned(), kept_id, 152)
            .unwrap();
        writer.flush().unwrap();

        let disk_raw = fs::read_to_string(writer.file_path()).unwrap();
        assert!(!disk_raw.contains("abcdefghijklmnopqrstuvwx"));
        assert!(disk_raw.contains("[redacted]"));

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

    #[test]
    fn transcript_enforces_unix_modes_depth_safety_and_loads_all_ts_entry_types() {
        let base = tempdir().unwrap();
        let sess_dir = base.path().join("private-sessions");
        let writer = SessionWriter::open_or_create(
            &sess_dir,
            "perm-test-01",
            "/Users/dev/repo",
            None,
            Some("Verify modes"),
        )
        .unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir_mode = fs::metadata(&sess_dir).unwrap().permissions().mode() & 0o777;
            let file_mode = fs::metadata(writer.file_path())
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(dir_mode, 0o700);
            assert_eq!(file_mode, 0o600);
        }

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

        // Append TS-only entry variants directly and verify `load_session_file` succeeds
        let leaf = writer.leaf_id().unwrap().to_owned();
        let extra_lines = [
            json!({"type":"thinking_level_change","id":"tl1","parentId":leaf,"timestamp":"2026-12-01T00:00:02.000Z","thinkingLevel":"high"}),
            json!({"type":"model_change","id":"mc1","parentId":"tl1","timestamp":"2026-12-01T00:00:03.000Z","provider":"anthropic","modelId":"claude-sonnet-4-5"}),
            json!({"type":"usage","id":"us1","parentId":"mc1","timestamp":"2026-12-01T00:00:04.000Z","source":"classifier","usage":{"totalTokens":10}}),
            json!({"type":"label","id":"lb1","parentId":"us1","timestamp":"2026-12-01T00:00:05.000Z","targetId":"mc1","label":"good"}),
            json!({"type":"branch_summary","id":"bs1","parentId":"lb1","timestamp":"2026-12-01T00:00:06.000Z","fromId":"tl1","summary":"Earlier branch notes"}),
            json!({"type":"unknown_future_entry","id":"uf1","parentId":"bs1","timestamp":"2026-12-01T00:00:07.000Z","payload":123}),
        ];
        let mut raw_append = String::new();
        for item in &extra_lines {
            raw_append.push_str(&serde_json::to_string(item).unwrap());
            raw_append.push('\n');
        }
        fs::write(
            writer.file_path(),
            format!(
                "{}{raw_append}",
                fs::read_to_string(writer.file_path()).unwrap()
            ),
        )
        .unwrap();

        let loaded = load_session_file(writer.file_path()).unwrap();
        assert_eq!(loaded.leaf_id.as_deref(), Some("uf1"));
        let msgs = loaded.build_branch_messages();
        assert!(
            msgs.iter()
                .any(|m| m.text().contains("Earlier branch notes"))
        );
    }

    /// Malformed and torn lines are skipped, CRLF endings load the same, and invalid UTF-8 fails the load.
    #[test]
    fn the_loader_skips_bad_lines_reads_crlf_and_refuses_invalid_utf8() {
        let dir = tempdir().unwrap();
        let mut writer =
            SessionWriter::open_or_create(dir.path(), "loader-01", "/repo", None, None).unwrap();
        let mut last = String::new();
        for i in 0..50 {
            last = writer
                .append_message(&AgentMessage::user(format!("message {i}")), None)
                .unwrap();
        }
        writer.flush().unwrap();
        let clean = fs::read_to_string(writer.file_path()).unwrap();
        let path = dir.path().join("damaged.jsonl");
        let deep = format!("{}{}", "[".repeat(200), "]".repeat(200));
        let mut lines: Vec<&str> = clean.lines().collect();
        lines.insert(3, "{not json");
        lines.insert(5, &deep);
        lines.insert(7, "");
        let damaged = format!("{}\n{{\"type\":\"message\",\"id\":", lines.join("\n"));
        fs::write(&path, &damaged).unwrap();
        let loaded = load_session_file(&path).unwrap();
        assert_eq!(loaded.entries.len(), 50);
        assert_eq!(loaded.leaf_id.as_deref(), Some(last.as_str()));

        let crlf = dir.path().join("crlf.jsonl");
        fs::write(&crlf, damaged.replace('\n', "\r\n")).unwrap();
        let crlf_loaded = load_session_file(&crlf).unwrap();
        assert_eq!(crlf_loaded.entries.len(), 50);
        assert_eq!(crlf_loaded.leaf_id, loaded.leaf_id);

        let invalid = dir.path().join("invalid.jsonl");
        let mut bytes = clean.into_bytes();
        bytes.extend_from_slice(b"{\"a\":\"\xff\"}\n");
        fs::write(&invalid, bytes).unwrap();
        let error = load_session_file(&invalid).err().unwrap();
        assert!(error.starts_with("Failed reading session file"), "{error}");

        let empty = dir.path().join("empty.jsonl");
        fs::write(&empty, "\n\n").unwrap();
        assert!(
            load_session_file(&empty)
                .err()
                .unwrap()
                .contains("is empty")
        );
    }
}
