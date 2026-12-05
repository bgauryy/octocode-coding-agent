//! Version-3 `.jsonl` transcript writer and reader wire-compatible with
//! `packages/coding-agent/src/core/session-manager/file-reader.ts` and `PooledSessionSink`.

use crate::codec::{MAX_JSON_DEPTH, SessionCodec, json_exceeds_depth};
use octocode_core_contracts::messages::{AgentMessage, Role};
use octocode_core_contracts::session::{CURRENT_SESSION_VERSION, SessionEntry, SessionHeader};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)
            .map_err(|err| format!("Failed creating session dir {}: {err}", dir.display()))?;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).map_err(|err| {
            format!(
                "Failed setting 0700 permissions on session dir {}: {err}",
                dir.display()
            )
        })?;
        Ok(())
    }
    #[cfg(not(unix))]
    {
        fs::create_dir_all(dir)
            .map_err(|err| format!("Failed creating session dir {}: {err}", dir.display()))
    }
}

fn open_private_append(path: &Path) -> Result<fs::File, String> {
    let mut opts = OpenOptions::new();
    opts.create(true).append(true);
    #[cfg(unix)]
    {
        opts.mode(0o600);
    }
    let file = opts.open(path).map_err(|err| {
        format!(
            "Failed opening session file {} for append: {err}",
            path.display()
        )
    })?;
    #[cfg(unix)]
    {
        fs::set_permissions(path, fs::Permissions::from_mode(0o600)).map_err(|err| {
            format!(
                "Failed setting 0600 permissions on session file {}: {err}",
                path.display()
            )
        })?;
    }
    Ok(file)
}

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

/// Convert `AgentMessage` to the `SessionMessageEntry.message` wire JSON: the message as it is, with the fields the
/// TypeScript reader expects filled in when a Rust-made message lacks them (a timestamp, an assistant's usage and stop reason).
#[must_use]
pub fn agent_message_to_session_json(msg: &AgentMessage) -> Value {
    let mut value =
        serde_json::to_value(msg).unwrap_or_else(|_| json!({ "role": msg.role.as_str() }));
    let Some(object) = value.as_object_mut() else {
        return value;
    };
    object
        .entry("timestamp")
        .or_insert_with(|| json!(now_epoch_ms()));
    if msg.role == Role::Assistant {
        object.entry("usage").or_insert_with(|| {
            json!({
                "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 0,
                "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0 }
            })
        });
        object.entry("stopReason").or_insert_with(|| json!("stop"));
    }
    value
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

/// Convert a decoded `SessionMessageEntry.message` JSON object into `AgentMessage`, keeping every role, block and
/// field. `None` only when the value is not a message object with a string `role`.
#[must_use]
pub fn session_json_to_agent_message(msg: &Value) -> Option<AgentMessage> {
    serde_json::from_value(msg.clone()).ok()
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

        // Collect `ContextEdit` overrides and latest `Compaction` index on this branch
        let mut edits: BTreeMap<&str, Option<&Value>> = BTreeMap::new();
        let mut latest_compaction: Option<(usize, &str, &str)> = None;
        for (idx, entry) in chain.iter().enumerate() {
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
                    latest_compaction = Some((idx, summary.as_str(), first_kept_entry_id.as_str()));
                }
                _ => {}
            }
        }

        let mut active_entries: Vec<&SessionEntry> = Vec::new();
        let mut out = Vec::new();
        if let Some((compaction_idx, summary, kept_id)) = latest_compaction {
            out.push(AgentMessage::user(format!(
                "[Compacted earlier session summary]\n{summary}"
            )));
            let mut found_kept = false;
            for entry in &chain[..compaction_idx] {
                if entry.id() == kept_id {
                    found_kept = true;
                }
                if found_kept {
                    active_entries.push(*entry);
                }
            }
            for entry in &chain[compaction_idx.saturating_add(1)..] {
                active_entries.push(*entry);
            }
        } else {
            active_entries.extend(chain);
        }

        for entry in active_entries {
            match entry {
                SessionEntry::Message { id, message, .. } => {
                    let effective: std::borrow::Cow<'_, Value> = match edits.get(id.as_str()) {
                        Some(None) => continue,
                        Some(Some(repl)) => {
                            if repl.get("role").is_some() {
                                std::borrow::Cow::Borrowed(*repl)
                            } else if let Some(content) = repl.get("content") {
                                let mut merged = message.clone();
                                if let Some(obj) = merged.as_object_mut() {
                                    obj.insert("content".to_owned(), content.clone());
                                }
                                std::borrow::Cow::Owned(merged)
                            } else {
                                std::borrow::Cow::Borrowed(*repl)
                            }
                        }
                        None => std::borrow::Cow::Borrowed(message),
                    };
                    if let Some(agent_msg) = session_json_to_agent_message(&effective) {
                        out.push(agent_msg);
                    }
                }
                SessionEntry::CustomMessage { id, content, .. } => {
                    if matches!(edits.get(id.as_str()), Some(None)) {
                        continue;
                    }
                    let effective_content = edits
                        .get(id.as_str())
                        .and_then(|r| r.and_then(|v| v.get("content")))
                        .unwrap_or(content);
                    let text = extract_text_content(effective_content);
                    if !text.is_empty() {
                        out.push(AgentMessage::user(text));
                    }
                }
                SessionEntry::BranchSummary { summary, .. } if !summary.is_empty() => {
                    out.push(AgentMessage::user(format!("[Branch summary]\n{summary}")));
                }
                _ => {}
            }
        }
        out
    }
}

/// Load and decode a v3 `.jsonl` session file written by either TypeScript or Rust. Lines are read one at a time, so
/// only one raw line is held beside the decoded entries; a line that is not UTF-8 fails the load.
pub fn load_session_file(path: &Path) -> Result<LoadedSession, String> {
    let read_failed =
        |err: std::io::Error| format!("Failed reading session file {}: {err}", path.display());
    let mut reader = BufReader::new(fs::File::open(path).map_err(read_failed)?);
    let mut codec = SessionCodec::new();
    let mut header: Option<SessionHeader> = None;
    let mut entries = Vec::new();
    let mut leaf_id: Option<String> = None;
    let mut line = String::new();

    loop {
        line.clear();
        if reader.read_line(&mut line).map_err(read_failed)? == 0 {
            break;
        }
        let trimmed = line.trim();
        if trimmed.is_empty() || json_exceeds_depth(trimmed, MAX_JSON_DEPTH) {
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
    /// The message entries the file had when it was opened, in file order: `(entry id, message)`.
    existing_messages: Vec<(String, Value)>,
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
        ensure_private_dir(dir)?;

        if let Some(existing) = find_existing_session_file(dir, session_id) {
            let loaded = load_session_file(&existing)?;
            let message_count = loaded
                .entries
                .iter()
                .filter(|e| matches!(e, SessionEntry::Message { .. }))
                .count();
            let known_ids = loaded.entries.iter().map(|e| e.id().to_owned()).collect();
            let existing_messages = loaded
                .entries
                .iter()
                .filter_map(|entry| match entry {
                    SessionEntry::Message { id, message, .. } => {
                        Some((id.clone(), message.clone()))
                    }
                    _ => None,
                })
                .collect();
            return Ok(Self {
                existing_messages,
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
            existing_messages: Vec::new(),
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

    /// Entry ids for the history a resumed run starts from, in order (shorter when the file cannot be matched to it).
    /// When the file holds exactly as many messages as the history, they are the file's messages in order; otherwise
    /// the history is matched to the file's first messages by role and content for as long as they agree.
    #[must_use]
    pub fn history_entry_ids(&self, history: &[AgentMessage]) -> Vec<String> {
        if history.len() == self.existing_messages.len() {
            return self
                .existing_messages
                .iter()
                .map(|(id, _)| id.clone())
                .collect();
        }
        history
            .iter()
            .zip(&self.existing_messages)
            .take_while(|(msg, (_, stored))| {
                serde_json::to_value(msg).is_ok_and(|now| {
                    now.get("role") == stored.get("role")
                        && now.get("content") == stored.get("content")
                })
            })
            .map(|(_, (id, _))| id.clone())
            .collect()
    }

    pub fn append_entry(&mut self, entry: &SessionEntry) -> Result<String, String> {
        let raw_val = serde_json::to_value(entry)
            .map_err(|err| format!("Failed converting entry to JSON: {err}"))?;
        let line = self.codec.encode_record_line(&raw_val)?;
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

        let mut file = open_private_append(&self.file_path)?;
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
