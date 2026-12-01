//! Version-3 `.jsonl` transcript writer and reader wire-compatible with
//! `packages/coding-agent/src/core/session-manager/file-reader.ts` and `PooledSessionSink`.

use crate::codec::SessionCodec;
use octocode_core_contracts::messages::{AgentMessage, TokenUsage, ToolCall};
use octocode_core_contracts::session::{CURRENT_SESSION_VERSION, SessionEntry, SessionHeader};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
}

/// Format an ISO-8601 UTC timestamp (`YYYY-MM-DDTHH:MM:SS.mmmZ`) without external chrono bloat.
#[must_use]
pub fn now_iso8601_utc() -> String {
    epoch_ms_to_iso8601(now_epoch_ms())
}

#[must_use]
pub fn epoch_ms_to_iso8601(epoch_ms: u64) -> String {
    let millis = epoch_ms % 1000;
    let total_secs = epoch_ms / 1000;
    let secs_of_day = total_secs % 86_400;
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;

    // Howard Hinnant civil-from-days algorithm
    let days = i64::try_from(total_secs / 86_400).unwrap_or(0) + 719_468;
    let era = if days >= 0 { days } else { days - 146_096 } / 146_097;
    let doe = days - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let mut year = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    if month <= 2 {
        year += 1;
    }

    format!("{year:04}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{millis:03}Z")
}

/// Exact filename layout matching TypeScript `getSessionFilePath(dir, timestamp, id)`.
#[must_use]
pub fn session_file_path(dir: &Path, timestamp_iso: &str, session_id: &str) -> PathBuf {
    let stamp: String = timestamp_iso
        .chars()
        .map(|c| if c == ':' || c == '.' { '-' } else { c })
        .collect();
    dir.join(format!("{stamp}_{session_id}.jsonl"))
}

fn generate_short_id(existing: &BTreeSet<String>) -> String {
    for _ in 0..100 {
        let candidate: String = Uuid::new_v4()
            .simple()
            .to_string()
            .chars()
            .take(8)
            .collect();
        if !existing.contains(&candidate) {
            return candidate;
        }
    }
    Uuid::new_v4().to_string()
}

/// Convert `AgentMessage` to the exact Pi/Octocode `SessionMessageEntry.message` wire JSON.
#[must_use]
pub fn agent_message_to_session_json(msg: &AgentMessage) -> Value {
    let ts = now_epoch_ms();
    match msg {
        AgentMessage::User { content, timestamp } => json!({
            "role": "user",
            "content": [{ "type": "text", "text": content }],
            "timestamp": timestamp.unwrap_or(ts),
        }),
        AgentMessage::Assistant {
            text,
            thinking,
            tool_calls,
            usage,
            stop_reason,
            timestamp,
        } => {
            let mut parts: Vec<Value> = Vec::new();
            if let Some(thought) = thinking
                && !thought.is_empty()
            {
                parts.push(json!({ "type": "thinking", "thinking": thought }));
            }
            if !text.is_empty() {
                parts.push(json!({ "type": "text", "text": text }));
            }
            for call in tool_calls {
                parts.push(json!({
                    "type": "toolCall",
                    "id": call.id,
                    "name": call.name,
                    "arguments": call.arguments,
                }));
            }
            json!({
                "role": "assistant",
                "content": parts,
                "usage": {
                    "input": usage.input,
                    "output": usage.output,
                    "cacheRead": usage.cache_read,
                    "cacheWrite": usage.cache_write,
                    "totalTokens": usage.total_tokens,
                    "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0 }
                },
                "stopReason": if stop_reason.is_empty() { "stop" } else { stop_reason },
                "timestamp": timestamp.unwrap_or(ts),
            })
        }
        AgentMessage::ToolResult {
            tool_call_id,
            tool_name,
            content,
            is_error,
            details,
            timestamp,
        } => {
            let mut obj = json!({
                "role": "toolResult",
                "toolCallId": tool_call_id,
                "toolName": tool_name,
                "content": [{ "type": "text", "text": content }],
                "isError": is_error,
                "timestamp": timestamp.unwrap_or(ts),
            });
            if let Some(d) = details {
                obj["details"] = d.clone();
            }
            obj
        }
    }
}

fn extract_text_content(val: &Value) -> String {
    if let Some(s) = val.as_str() {
        return s.to_owned();
    }
    if let Some(arr) = val.as_array() {
        let chunks: Vec<&str> = arr
            .iter()
            .filter_map(|part| {
                if part.get("type").and_then(Value::as_str) == Some("text") {
                    part.get("text").and_then(Value::as_str)
                } else {
                    None
                }
            })
            .collect();
        return chunks.join("\n");
    }
    String::new()
}

/// Convert a decoded `SessionMessageEntry.message` JSON object back into `AgentMessage`.
#[must_use]
pub fn session_json_to_agent_message(msg: &Value) -> Option<AgentMessage> {
    let role = msg.get("role").and_then(Value::as_str)?;
    let timestamp = msg.get("timestamp").and_then(Value::as_u64);
    match role {
        "user" => {
            let content = msg
                .get("content")
                .map_or_else(String::new, extract_text_content);
            Some(AgentMessage::User { content, timestamp })
        }
        "assistant" => {
            let mut text_parts = Vec::new();
            let mut thinking_parts = Vec::new();
            let mut tool_calls = Vec::new();
            if let Some(arr) = msg.get("content").and_then(Value::as_array) {
                for part in arr {
                    match part.get("type").and_then(Value::as_str) {
                        Some("text") => {
                            if let Some(t) = part.get("text").and_then(Value::as_str) {
                                text_parts.push(t);
                            }
                        }
                        Some("thinking") => {
                            if let Some(t) = part.get("thinking").and_then(Value::as_str) {
                                thinking_parts.push(t);
                            }
                        }
                        Some("toolCall") => {
                            if let (Some(id), Some(name)) = (
                                part.get("id").and_then(Value::as_str),
                                part.get("name").and_then(Value::as_str),
                            ) {
                                tool_calls.push(ToolCall {
                                    id: id.to_owned(),
                                    name: name.to_owned(),
                                    arguments: part
                                        .get("arguments")
                                        .cloned()
                                        .unwrap_or_else(|| json!({})),
                                });
                            }
                        }
                        _ => {}
                    }
                }
            } else if let Some(s) = msg.get("content").and_then(Value::as_str) {
                text_parts.push(s);
            }
            let usage_val = msg.get("usage");
            let usage = TokenUsage {
                input: usage_val
                    .and_then(|u| u.get("input"))
                    .and_then(Value::as_u64)
                    .unwrap_or(0),
                output: usage_val
                    .and_then(|u| u.get("output"))
                    .and_then(Value::as_u64)
                    .unwrap_or(0),
                cache_read: usage_val
                    .and_then(|u| u.get("cacheRead"))
                    .and_then(Value::as_u64)
                    .unwrap_or(0),
                cache_write: usage_val
                    .and_then(|u| u.get("cacheWrite"))
                    .and_then(Value::as_u64)
                    .unwrap_or(0),
                total_tokens: usage_val
                    .and_then(|u| u.get("totalTokens"))
                    .and_then(Value::as_u64)
                    .unwrap_or(0),
            };
            let stop_reason = msg
                .get("stopReason")
                .and_then(Value::as_str)
                .unwrap_or("stop")
                .to_owned();
            Some(AgentMessage::Assistant {
                text: text_parts.join(""),
                thinking: (!thinking_parts.is_empty()).then(|| thinking_parts.join("")),
                tool_calls,
                usage,
                stop_reason,
                timestamp,
            })
        }
        "toolResult" => {
            let tool_call_id = msg.get("toolCallId").and_then(Value::as_str)?.to_owned();
            let tool_name = msg
                .get("toolName")
                .and_then(Value::as_str)
                .unwrap_or("unknown")
                .to_owned();
            let content = msg
                .get("content")
                .map_or_else(String::new, extract_text_content);
            let is_error = msg.get("isError").and_then(Value::as_bool).unwrap_or(false);
            let details = msg.get("details").cloned();
            Some(AgentMessage::ToolResult {
                tool_call_id,
                tool_name,
                content,
                is_error,
                details,
                timestamp,
            })
        }
        _ => None,
    }
}

/// Loaded v3 session file with decoded entries and active branch projection.
#[derive(Clone, Debug)]
pub struct LoadedSession {
    pub header: SessionHeader,
    pub entries: Vec<SessionEntry>,
    pub leaf_id: Option<String>,
    pub codec: SessionCodec,
}

impl LoadedSession {
    /// Reconstruct the active conversation context along `leaf_id`, honoring `ContextEdit`
    /// replacements and `Compaction` cut points.
    #[must_use]
    pub fn build_branch_messages(&self) -> Vec<AgentMessage> {
        let Some(leaf) = &self.leaf_id else {
            return Vec::new();
        };
        let by_id: BTreeMap<&str, &SessionEntry> =
            self.entries.iter().map(|e| (e.id(), e)).collect();
        let mut chain: Vec<&SessionEntry> = Vec::new();
        let mut cur = Some(leaf.as_str());
        let mut visited = BTreeSet::new();
        while let Some(id) = cur {
            if !visited.insert(id) {
                break;
            }
            let Some(entry) = by_id.get(id).copied() else {
                break;
            };
            chain.push(entry);
            cur = entry.parent_id();
        }
        chain.reverse();

        // Collect `ContextEdit` overrides on this branch
        let mut edits: BTreeMap<&str, Option<&Value>> = BTreeMap::new();
        let mut latest_compaction: Option<(&str, &str)> = None;
        for entry in &chain {
            match entry {
                SessionEntry::ContextEdit {
                    target_id,
                    replacement,
                    ..
                } => {
                    edits.insert(target_id.as_str(), replacement.as_ref());
                }
                SessionEntry::Compaction {
                    summary,
                    first_kept_entry_id,
                    ..
                } => {
                    latest_compaction = Some((summary.as_str(), first_kept_entry_id.as_str()));
                }
                _ => {}
            }
        }

        let mut out = Vec::new();
        let mut skipping_until_kept = latest_compaction.map(|(summary, kept_id)| {
            out.push(AgentMessage::User {
                content: format!("[Compacted earlier session summary]\n{summary}"),
                timestamp: None,
            });
            kept_id
        });

        for entry in chain {
            if let Some(kept_id) = skipping_until_kept {
                if entry.id() == kept_id {
                    skipping_until_kept = None;
                } else {
                    continue;
                }
            }
            if let SessionEntry::Message { id, message, .. } = entry {
                let effective = match edits.get(id.as_str()) {
                    Some(None) => continue,
                    Some(Some(repl)) => *repl,
                    None => message,
                };
                if let Some(agent_msg) = session_json_to_agent_message(effective) {
                    out.push(agent_msg);
                }
            }
        }
        out
    }
}

/// Load and decode a v3 `.jsonl` session file written by either TypeScript or Rust.
pub fn load_session_file(path: &Path) -> Result<LoadedSession, String> {
    let raw = fs::read_to_string(path)
        .map_err(|err| format!("Failed reading session file {}: {err}", path.display()))?;
    let mut codec = SessionCodec::new();
    let mut header: Option<SessionHeader> = None;
    let mut entries = Vec::new();
    let mut leaf_id: Option<String> = None;

    for line in raw.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
            // Torn trailing line is skipped cleanly, matching TS `parseSessionEntries`.
            continue;
        };
        if header.is_none() {
            let parsed_header: SessionHeader = serde_json::from_value(val)
                .map_err(|err| format!("Invalid session header in {}: {err}", path.display()))?;
            if parsed_header.version != CURRENT_SESSION_VERSION {
                return Err(format!(
                    "Session file {} has version {}, expected {CURRENT_SESSION_VERSION}",
                    path.display(),
                    parsed_header.version
                ));
            }
            header = Some(parsed_header);
            continue;
        }
        let decoded_val = codec.decode_record(&val);
        if let Ok(entry) = serde_json::from_value::<SessionEntry>(decoded_val) {
            leaf_id = Some(entry.id().to_owned());
            entries.push(entry);
        }
    }

    let Some(header) = header else {
        return Err(format!("Session file {} is empty", path.display()));
    };
    Ok(LoadedSession {
        header,
        entries,
        leaf_id,
        codec,
    })
}

fn find_existing_session_file(dir: &Path, session_id: &str) -> Option<PathBuf> {
    let suffix = format!("_{session_id}.jsonl");
    let read_dir = fs::read_dir(dir).ok()?;
    let mut matches: Vec<PathBuf> = read_dir
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|name| name.ends_with(&suffix))
        })
        .collect();
    matches.sort();
    matches.pop()
}

/// Append-only v3 `.jsonl` transcript writer using `SessionCodec` and buffered turn flushes.
pub struct SessionWriter {
    file_path: PathBuf,
    session_id: String,
    leaf_id: Option<String>,
    message_count: usize,
    known_ids: BTreeSet<String>,
    codec: SessionCodec,
    pending_lines: Vec<String>,
}

impl SessionWriter {
    /// Open an existing `_*_<session_id>.jsonl` in `dir` or create a new v3 `.jsonl` transcript.
    pub fn open_or_create(
        dir: &Path,
        session_id: &str,
        cwd: &str,
        parent_session: Option<String>,
        goal: Option<&str>,
    ) -> Result<Self, String> {
        fs::create_dir_all(dir)
            .map_err(|err| format!("Failed creating session dir {}: {err}", dir.display()))?;

        if let Some(existing) = find_existing_session_file(dir, session_id) {
            let loaded = load_session_file(&existing)?;
            let message_count = loaded
                .entries
                .iter()
                .filter(|e| matches!(e, SessionEntry::Message { .. }))
                .count();
            let known_ids = loaded.entries.iter().map(|e| e.id().to_owned()).collect();
            return Ok(Self {
                file_path: existing,
                session_id: session_id.to_owned(),
                leaf_id: loaded.leaf_id,
                message_count,
                known_ids,
                codec: loaded.codec,
                pending_lines: Vec::new(),
            });
        }

        let timestamp = now_iso8601_utc();
        let header = SessionHeader::new(
            session_id.to_owned(),
            timestamp.clone(),
            cwd.to_owned(),
            parent_session,
        );
        let file_path = session_file_path(dir, &timestamp, session_id);
        let header_line = serde_json::to_string(&header)
            .map_err(|err| format!("Failed serializing session header: {err}"))?;

        let mut writer = Self {
            file_path,
            session_id: session_id.to_owned(),
            leaf_id: None,
            message_count: 0,
            known_ids: BTreeSet::new(),
            codec: SessionCodec::new(),
            pending_lines: vec![header_line],
        };
        if let Some(goal_text) = goal
            && !goal_text.trim().is_empty()
        {
            writer.append_session_name(goal_text, Some("goal"))?;
        }
        writer.flush()?;
        Ok(writer)
    }

    #[must_use]
    pub fn file_path(&self) -> &Path {
        &self.file_path
    }

    #[must_use]
    pub fn session_id(&self) -> &str {
        &self.session_id
    }

    #[must_use]
    pub fn leaf_id(&self) -> Option<&str> {
        self.leaf_id.as_deref()
    }

    #[must_use]
    pub const fn has_messages(&self) -> bool {
        self.message_count > 0
    }

    pub fn append_entry(&mut self, entry: &SessionEntry) -> Result<String, String> {
        let raw_val = serde_json::to_value(entry)
            .map_err(|err| format!("Failed converting entry to JSON: {err}"))?;
        let encoded = self.codec.encode_record(&raw_val);
        let line = serde_json::to_string(&encoded)
            .map_err(|err| format!("Failed serializing session line: {err}"))?;
        let id = entry.id().to_owned();
        if matches!(entry, SessionEntry::Message { .. }) {
            self.message_count = self.message_count.saturating_add(1);
        }
        self.known_ids.insert(id.clone());
        self.leaf_id = Some(id.clone());
        self.pending_lines.push(line);
        Ok(id)
    }

    pub fn append_message(
        &mut self,
        msg: &AgentMessage,
        origin: Option<&str>,
    ) -> Result<String, String> {
        let id = generate_short_id(&self.known_ids);
        let entry = SessionEntry::Message {
            id,
            parent_id: self.leaf_id.clone(),
            timestamp: now_iso8601_utc(),
            message: agent_message_to_session_json(msg),
            origin: origin.map(str::to_owned),
            billing: None,
        };
        self.append_entry(&entry)
    }

    pub fn append_session_name(
        &mut self,
        name: &str,
        source: Option<&str>,
    ) -> Result<String, String> {
        let id = generate_short_id(&self.known_ids);
        let entry = SessionEntry::SessionInfo {
            id,
            parent_id: self.leaf_id.clone(),
            timestamp: now_iso8601_utc(),
            name: Some(name.to_owned()),
            source: source.map(str::to_owned),
        };
        self.append_entry(&entry)
    }

    pub fn append_compaction(
        &mut self,
        summary: String,
        first_kept_entry_id: String,
        tokens_before: u64,
    ) -> Result<String, String> {
        let id = generate_short_id(&self.known_ids);
        let entry = SessionEntry::Compaction {
            id,
            parent_id: self.leaf_id.clone(),
            timestamp: now_iso8601_utc(),
            summary,
            first_kept_entry_id,
            tokens_before,
            details: None,
        };
        self.append_entry(&entry)
    }

    /// Flush buffered JSONL lines to disk in a single write syscall.
    pub fn flush(&mut self) -> Result<(), String> {
        if self.pending_lines.is_empty() {
            return Ok(());
        }
        let mut payload = self.pending_lines.join("\n");
        payload.push('\n');

        let mut file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.file_path)
            .map_err(|err| {
                format!(
                    "Failed opening session file {} for append: {err}",
                    self.file_path.display()
                )
            })?;
        file.write_all(payload.as_bytes()).map_err(|err| {
            format!(
                "Failed appending session file {}: {err}",
                self.file_path.display()
            )
        })?;
        self.pending_lines.clear();
        Ok(())
    }
}
