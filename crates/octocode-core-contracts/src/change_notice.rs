//! The facts the TypeScript host puts to the Rust change-notice rule and its plan
//! (`packages/contracts/src/change-notice.ts` is the source of truth). The host watches what a session holds and names
//! each change's writer; Rust decides what is told, what waits out the debounce and what is only related.
//! `packages/contracts/test/change-notice.test.ts` writes `fixtures/change-notice/*.ndjson`; every line here must decode
//! into its type and encode back to the same JSON.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// What happened to the path.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChangeKind {
    Changed,
    Created,
    Removed,
}

/// How the changed path relates to what the session holds.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChangeRelation {
    /// The path itself is held.
    Held,
    /// A file in the folder of a held file.
    Parent,
    /// A file a held file imports, or one importing it.
    Import,
}

/// Who wrote it: another agent's recorded edit, or nobody the edit log names.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChangeActor {
    Agent,
    Outside,
}

/// One change the host saw on disk; paths are workspace-relative, `/`-separated.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChangeEvent {
    pub path: String,
    pub kind: ChangeKind,
    pub at_ms: u64,
    pub relation: ChangeRelation,
    pub held_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub writer: Option<String>,
    /// One of the session's own writes was running when it happened.
    pub own_in_flight: bool,
    /// The paths (a `/`-ended one: a folder) those running writes are known to change.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub own_targets: Vec<String>,
    /// A running write whose targets are unknown (a command the parse cannot confine): the change is told, marked.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub own_unconfined: bool,
    /// That command, shortened, for the notice.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub own_command: Option<String>,
    /// The session's own `PathChanged` hook was running: a writer-less change is its own (the loop guard).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub own_hook: bool,
}

/// What this session waits on: changes by these agents or under these paths stay quiet.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChangeWaiting {
    pub agents: Vec<String>,
    pub paths: Vec<String>,
}

/// The buffered changes and the rule's state.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChangeNoticeFacts {
    pub now_ms: u64,
    #[serde(rename = "self")]
    pub self_name: String,
    pub debounce_ms: u64,
    pub max_related: u32,
    pub events: Vec<ChangeEvent>,
    pub last_notified: BTreeMap<String, u64>,
    pub waiting: ChangeWaiting,
}

/// One path to tell, its changes in the flush coalesced.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChangeNotice {
    pub path: String,
    pub kind: ChangeKind,
    pub actor: ChangeActor,
    pub agents: Vec<String>,
    pub relation: ChangeRelation,
    pub held_path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub item: Option<String>,
    pub at_ms: u64,
    /// A writer-less change made while the session's own unconfined command ran: that command (it may be its own).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub during: Option<String>,
}

/// What to tell now, what to send again at `due_ms`, and the state for the next plan.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChangeNoticePlan {
    pub notices: Vec<ChangeNotice>,
    pub related: Vec<ChangeNotice>,
    pub more_related: u32,
    pub deferred: Vec<ChangeEvent>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub due_ms: Option<u64>,
    pub last_notified: BTreeMap<String, u64>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;
    use std::path::{Path, PathBuf};

    fn fixture_dir() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/change-notice")
    }

    #[test]
    fn every_fixture_line_decodes_into_its_type_and_encodes_back_unchanged()
    -> Result<(), Box<dyn std::error::Error>> {
        let mut seen = 0;
        for name in ["facts.ndjson", "plan.ndjson"] {
            let path = fixture_dir().join(name);
            let text = std::fs::read_to_string(&path).map_err(|error| {
                format!(
                    "{}: {error}; generate it with OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1 npx vitest --run \
                     test/change-notice.test.ts (in packages/contracts)",
                    path.display()
                )
            })?;
            for (number, line) in text.lines().enumerate() {
                let value: Value = serde_json::from_str(line)?;
                let again = if name == "facts.ndjson" {
                    serde_json::to_value(serde_json::from_value::<ChangeNoticeFacts>(
                        value.clone(),
                    )?)?
                } else {
                    serde_json::to_value(serde_json::from_value::<ChangeNoticePlan>(
                        value.clone(),
                    )?)?
                };
                assert_eq!(again, value, "{name}:{} changes on re-encode", number + 1);
                seen += 1;
            }
        }
        assert_eq!(seen, 4);
        Ok(())
    }
}
