//! Version-3 JSONL session transcript types, wire-compatible with
//! `packages/coding-agent/src/core/session-manager/types.ts`.

use serde::de::Error as DeError;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::Value;

/// Current on-disk session format version (`CURRENT_SESSION_VERSION` in TypeScript).
pub const CURRENT_SESSION_VERSION: u32 = 3;

/// First physical JSONL record of every v3 `.jsonl` transcript file.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionHeader {
    #[serde(rename = "type")]
    pub record_type: String,
    pub version: u32,
    pub id: String,
    pub timestamp: String,
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_session: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_session_id: Option<String>,
}

impl SessionHeader {
    #[must_use]
    pub fn new(id: String, timestamp: String, cwd: String, parent_session: Option<String>) -> Self {
        Self {
            record_type: "session".to_owned(),
            version: CURRENT_SESSION_VERSION,
            id,
            timestamp,
            cwd,
            parent_session,
            parent_session_id: None,
        }
    }
}

const KNOWN_ENTRY_TYPES: &[&str] = &[
    "message",
    "thinking_level_change",
    "model_change",
    "usage",
    "session_info",
    "compaction",
    "branch_summary",
    "context_edit",
    "custom_message",
    "custom",
    "label",
];

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum KnownSessionEntry {
    Message {
        id: String,
        #[serde(rename = "parentId")]
        parent_id: Option<String>,
        timestamp: String,
        message: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        origin: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        billing: Option<String>,
    },
    ThinkingLevelChange {
        id: String,
        #[serde(rename = "parentId")]
        parent_id: Option<String>,
        timestamp: String,
        #[serde(rename = "thinkingLevel")]
        thinking_level: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        billing: Option<String>,
    },
    ModelChange {
        id: String,
        #[serde(rename = "parentId")]
        parent_id: Option<String>,
        timestamp: String,
        provider: String,
        #[serde(rename = "modelId")]
        model_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        billing: Option<String>,
    },
    Usage {
        id: String,
        #[serde(rename = "parentId")]
        parent_id: Option<String>,
        timestamp: String,
        kind: String,
        #[serde(
            rename = "cacheRequestedAt",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        cache_requested_at: Option<String>,
        provider: String,
        model: String,
        usage: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        note: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        billing: Option<String>,
    },
    SessionInfo {
        id: String,
        #[serde(rename = "parentId")]
        parent_id: Option<String>,
        timestamp: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        source: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        billing: Option<String>,
    },
    Compaction {
        id: String,
        #[serde(rename = "parentId")]
        parent_id: Option<String>,
        timestamp: String,
        summary: String,
        #[serde(rename = "firstKeptEntryId")]
        first_kept_entry_id: String,
        #[serde(rename = "tokensBefore")]
        tokens_before: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        details: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        usage: Option<Value>,
        #[serde(rename = "fromHook", default, skip_serializing_if = "Option::is_none")]
        from_hook: Option<bool>,
        #[serde(
            rename = "systemMessage",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        system_message: Option<Value>,
        #[serde(
            rename = "systemFold",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        system_fold: Option<String>,
        #[serde(
            rename = "systemBase",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        system_base: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        billing: Option<String>,
    },
    BranchSummary {
        id: String,
        #[serde(rename = "parentId")]
        parent_id: Option<String>,
        timestamp: String,
        #[serde(rename = "fromId")]
        from_id: String,
        summary: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        details: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        usage: Option<Value>,
        #[serde(rename = "fromHook", default, skip_serializing_if = "Option::is_none")]
        from_hook: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        billing: Option<String>,
    },
    ContextEdit {
        id: String,
        #[serde(rename = "parentId")]
        parent_id: Option<String>,
        timestamp: String,
        #[serde(rename = "targetId")]
        target_id: String,
        replacement: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        billing: Option<String>,
    },
    CustomMessage {
        id: String,
        #[serde(rename = "parentId")]
        parent_id: Option<String>,
        timestamp: String,
        #[serde(rename = "customType")]
        custom_type: String,
        content: Value,
        #[serde(default)]
        display: Value,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        details: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        billing: Option<String>,
    },
    Custom {
        id: String,
        #[serde(rename = "parentId")]
        parent_id: Option<String>,
        timestamp: String,
        #[serde(rename = "customType")]
        custom_type: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        data: Option<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        billing: Option<String>,
    },
    Label {
        id: String,
        #[serde(rename = "parentId")]
        parent_id: Option<String>,
        timestamp: String,
        #[serde(rename = "targetId")]
        target_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        label: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        billing: Option<String>,
    },
}

/// Append-only tree node stored after [`SessionHeader`] in a `.jsonl` transcript.
#[derive(Clone, Debug, PartialEq)]
pub enum SessionEntry {
    Message {
        id: String,
        parent_id: Option<String>,
        timestamp: String,
        message: Value,
        origin: Option<String>,
        billing: Option<String>,
    },
    ThinkingLevelChange {
        id: String,
        parent_id: Option<String>,
        timestamp: String,
        thinking_level: String,
        billing: Option<String>,
    },
    ModelChange {
        id: String,
        parent_id: Option<String>,
        timestamp: String,
        provider: String,
        model_id: String,
        billing: Option<String>,
    },
    Usage {
        id: String,
        parent_id: Option<String>,
        timestamp: String,
        kind: String,
        cache_requested_at: Option<String>,
        provider: String,
        model: String,
        usage: Value,
        note: Option<String>,
        billing: Option<String>,
    },
    SessionInfo {
        id: String,
        parent_id: Option<String>,
        timestamp: String,
        name: Option<String>,
        source: Option<String>,
        billing: Option<String>,
    },
    Compaction {
        id: String,
        parent_id: Option<String>,
        timestamp: String,
        summary: String,
        first_kept_entry_id: String,
        tokens_before: u64,
        details: Option<Value>,
        usage: Option<Value>,
        from_hook: Option<bool>,
        system_message: Option<Value>,
        system_fold: Option<String>,
        system_base: Option<Value>,
        billing: Option<String>,
    },
    BranchSummary {
        id: String,
        parent_id: Option<String>,
        timestamp: String,
        from_id: String,
        summary: String,
        details: Option<Value>,
        usage: Option<Value>,
        from_hook: Option<bool>,
        billing: Option<String>,
    },
    ContextEdit {
        id: String,
        parent_id: Option<String>,
        timestamp: String,
        target_id: String,
        replacement: Option<Value>,
        billing: Option<String>,
    },
    CustomMessage {
        id: String,
        parent_id: Option<String>,
        timestamp: String,
        custom_type: String,
        content: Value,
        display: Value,
        details: Option<Value>,
        billing: Option<String>,
    },
    Custom {
        id: String,
        parent_id: Option<String>,
        timestamp: String,
        custom_type: String,
        data: Option<Value>,
        billing: Option<String>,
    },
    Label {
        id: String,
        parent_id: Option<String>,
        timestamp: String,
        target_id: String,
        label: Option<String>,
        billing: Option<String>,
    },
    /// Forward-compatible untyped fallback preserving tree links for unknown TypeScript entry types.
    Other {
        id: String,
        parent_id: Option<String>,
        raw: Value,
    },
}

impl From<KnownSessionEntry> for SessionEntry {
    fn from(known: KnownSessionEntry) -> Self {
        match known {
            KnownSessionEntry::Message {
                id,
                parent_id,
                timestamp,
                message,
                origin,
                billing,
            } => Self::Message {
                id,
                parent_id,
                timestamp,
                message,
                origin,
                billing,
            },
            KnownSessionEntry::ThinkingLevelChange {
                id,
                parent_id,
                timestamp,
                thinking_level,
                billing,
            } => Self::ThinkingLevelChange {
                id,
                parent_id,
                timestamp,
                thinking_level,
                billing,
            },
            KnownSessionEntry::ModelChange {
                id,
                parent_id,
                timestamp,
                provider,
                model_id,
                billing,
            } => Self::ModelChange {
                id,
                parent_id,
                timestamp,
                provider,
                model_id,
                billing,
            },
            KnownSessionEntry::Usage {
                id,
                parent_id,
                timestamp,
                kind,
                cache_requested_at,
                provider,
                model,
                usage,
                note,
                billing,
            } => Self::Usage {
                id,
                parent_id,
                timestamp,
                kind,
                cache_requested_at,
                provider,
                model,
                usage,
                note,
                billing,
            },
            KnownSessionEntry::SessionInfo {
                id,
                parent_id,
                timestamp,
                name,
                source,
                billing,
            } => Self::SessionInfo {
                id,
                parent_id,
                timestamp,
                name,
                source,
                billing,
            },
            KnownSessionEntry::Compaction {
                id,
                parent_id,
                timestamp,
                summary,
                first_kept_entry_id,
                tokens_before,
                details,
                usage,
                from_hook,
                system_message,
                system_fold,
                system_base,
                billing,
            } => Self::Compaction {
                id,
                parent_id,
                timestamp,
                summary,
                first_kept_entry_id,
                tokens_before,
                details,
                usage,
                from_hook,
                system_message,
                system_fold,
                system_base,
                billing,
            },
            KnownSessionEntry::BranchSummary {
                id,
                parent_id,
                timestamp,
                from_id,
                summary,
                details,
                usage,
                from_hook,
                billing,
            } => Self::BranchSummary {
                id,
                parent_id,
                timestamp,
                from_id,
                summary,
                details,
                usage,
                from_hook,
                billing,
            },
            KnownSessionEntry::ContextEdit {
                id,
                parent_id,
                timestamp,
                target_id,
                replacement,
                billing,
            } => Self::ContextEdit {
                id,
                parent_id,
                timestamp,
                target_id,
                replacement,
                billing,
            },
            KnownSessionEntry::CustomMessage {
                id,
                parent_id,
                timestamp,
                custom_type,
                content,
                display,
                details,
                billing,
            } => Self::CustomMessage {
                id,
                parent_id,
                timestamp,
                custom_type,
                content,
                display,
                details,
                billing,
            },
            KnownSessionEntry::Custom {
                id,
                parent_id,
                timestamp,
                custom_type,
                data,
                billing,
            } => Self::Custom {
                id,
                parent_id,
                timestamp,
                custom_type,
                data,
                billing,
            },
            KnownSessionEntry::Label {
                id,
                parent_id,
                timestamp,
                target_id,
                label,
                billing,
            } => Self::Label {
                id,
                parent_id,
                timestamp,
                target_id,
                label,
                billing,
            },
        }
    }
}

impl Serialize for SessionEntry {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Other { raw, .. } => raw.serialize(serializer),
            Self::Message {
                id,
                parent_id,
                timestamp,
                message,
                origin,
                billing,
            } => KnownSessionEntry::Message {
                id: id.clone(),
                parent_id: parent_id.clone(),
                timestamp: timestamp.clone(),
                message: message.clone(),
                origin: origin.clone(),
                billing: billing.clone(),
            }
            .serialize(serializer),
            Self::ThinkingLevelChange {
                id,
                parent_id,
                timestamp,
                thinking_level,
                billing,
            } => KnownSessionEntry::ThinkingLevelChange {
                id: id.clone(),
                parent_id: parent_id.clone(),
                timestamp: timestamp.clone(),
                thinking_level: thinking_level.clone(),
                billing: billing.clone(),
            }
            .serialize(serializer),
            Self::ModelChange {
                id,
                parent_id,
                timestamp,
                provider,
                model_id,
                billing,
            } => KnownSessionEntry::ModelChange {
                id: id.clone(),
                parent_id: parent_id.clone(),
                timestamp: timestamp.clone(),
                provider: provider.clone(),
                model_id: model_id.clone(),
                billing: billing.clone(),
            }
            .serialize(serializer),
            Self::Usage {
                id,
                parent_id,
                timestamp,
                kind,
                cache_requested_at,
                provider,
                model,
                usage,
                note,
                billing,
            } => KnownSessionEntry::Usage {
                id: id.clone(),
                parent_id: parent_id.clone(),
                timestamp: timestamp.clone(),
                kind: kind.clone(),
                cache_requested_at: cache_requested_at.clone(),
                provider: provider.clone(),
                model: model.clone(),
                usage: usage.clone(),
                note: note.clone(),
                billing: billing.clone(),
            }
            .serialize(serializer),
            Self::SessionInfo {
                id,
                parent_id,
                timestamp,
                name,
                source,
                billing,
            } => KnownSessionEntry::SessionInfo {
                id: id.clone(),
                parent_id: parent_id.clone(),
                timestamp: timestamp.clone(),
                name: name.clone(),
                source: source.clone(),
                billing: billing.clone(),
            }
            .serialize(serializer),
            Self::Compaction {
                id,
                parent_id,
                timestamp,
                summary,
                first_kept_entry_id,
                tokens_before,
                details,
                usage,
                from_hook,
                system_message,
                system_fold,
                system_base,
                billing,
            } => KnownSessionEntry::Compaction {
                id: id.clone(),
                parent_id: parent_id.clone(),
                timestamp: timestamp.clone(),
                summary: summary.clone(),
                first_kept_entry_id: first_kept_entry_id.clone(),
                tokens_before: *tokens_before,
                details: details.clone(),
                usage: usage.clone(),
                from_hook: *from_hook,
                system_message: system_message.clone(),
                system_fold: system_fold.clone(),
                system_base: system_base.clone(),
                billing: billing.clone(),
            }
            .serialize(serializer),
            Self::BranchSummary {
                id,
                parent_id,
                timestamp,
                from_id,
                summary,
                details,
                usage,
                from_hook,
                billing,
            } => KnownSessionEntry::BranchSummary {
                id: id.clone(),
                parent_id: parent_id.clone(),
                timestamp: timestamp.clone(),
                from_id: from_id.clone(),
                summary: summary.clone(),
                details: details.clone(),
                usage: usage.clone(),
                from_hook: *from_hook,
                billing: billing.clone(),
            }
            .serialize(serializer),
            Self::ContextEdit {
                id,
                parent_id,
                timestamp,
                target_id,
                replacement,
                billing,
            } => KnownSessionEntry::ContextEdit {
                id: id.clone(),
                parent_id: parent_id.clone(),
                timestamp: timestamp.clone(),
                target_id: target_id.clone(),
                replacement: replacement.clone(),
                billing: billing.clone(),
            }
            .serialize(serializer),
            Self::CustomMessage {
                id,
                parent_id,
                timestamp,
                custom_type,
                content,
                display,
                details,
                billing,
            } => KnownSessionEntry::CustomMessage {
                id: id.clone(),
                parent_id: parent_id.clone(),
                timestamp: timestamp.clone(),
                custom_type: custom_type.clone(),
                content: content.clone(),
                display: display.clone(),
                details: details.clone(),
                billing: billing.clone(),
            }
            .serialize(serializer),
            Self::Custom {
                id,
                parent_id,
                timestamp,
                custom_type,
                data,
                billing,
            } => KnownSessionEntry::Custom {
                id: id.clone(),
                parent_id: parent_id.clone(),
                timestamp: timestamp.clone(),
                custom_type: custom_type.clone(),
                data: data.clone(),
                billing: billing.clone(),
            }
            .serialize(serializer),
            Self::Label {
                id,
                parent_id,
                timestamp,
                target_id,
                label,
                billing,
            } => KnownSessionEntry::Label {
                id: id.clone(),
                parent_id: parent_id.clone(),
                timestamp: timestamp.clone(),
                target_id: target_id.clone(),
                label: label.clone(),
                billing: billing.clone(),
            }
            .serialize(serializer),
        }
    }
}

impl<'de> Deserialize<'de> for SessionEntry {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let raw = Value::deserialize(deserializer)?;
        let Some(obj) = raw.as_object() else {
            return Err(D::Error::custom("SessionEntry must be a JSON object"));
        };
        let Some(entry_type) = obj.get("type").and_then(Value::as_str) else {
            return Err(D::Error::missing_field("type"));
        };
        if KNOWN_ENTRY_TYPES.contains(&entry_type)
            && let Ok(known) = serde_json::from_value::<KnownSessionEntry>(raw.clone())
        {
            return Ok(Self::from(known));
        }
        let Some(id) = obj.get("id").and_then(Value::as_str) else {
            return Err(D::Error::missing_field("id"));
        };
        let parent_id = obj
            .get("parentId")
            .and_then(Value::as_str)
            .map(str::to_owned);
        Ok(Self::Other {
            id: id.to_owned(),
            parent_id,
            raw,
        })
    }
}

impl SessionEntry {
    #[must_use]
    pub fn id(&self) -> &str {
        match self {
            Self::Message { id, .. }
            | Self::ThinkingLevelChange { id, .. }
            | Self::ModelChange { id, .. }
            | Self::Usage { id, .. }
            | Self::SessionInfo { id, .. }
            | Self::Compaction { id, .. }
            | Self::BranchSummary { id, .. }
            | Self::ContextEdit { id, .. }
            | Self::CustomMessage { id, .. }
            | Self::Custom { id, .. }
            | Self::Label { id, .. }
            | Self::Other { id, .. } => id,
        }
    }

    #[must_use]
    pub fn parent_id(&self) -> Option<&str> {
        match self {
            Self::Message { parent_id, .. }
            | Self::ThinkingLevelChange { parent_id, .. }
            | Self::ModelChange { parent_id, .. }
            | Self::Usage { parent_id, .. }
            | Self::SessionInfo { parent_id, .. }
            | Self::Compaction { parent_id, .. }
            | Self::BranchSummary { parent_id, .. }
            | Self::ContextEdit { parent_id, .. }
            | Self::CustomMessage { parent_id, .. }
            | Self::Custom { parent_id, .. }
            | Self::Label { parent_id, .. }
            | Self::Other { parent_id, .. } => parent_id.as_deref(),
        }
    }
}
