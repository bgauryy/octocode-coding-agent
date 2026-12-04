//! The question the TypeScript host puts to the Rust permission judge and its answer, for the families of the
//! `GATE_STEPS` pipeline Rust decides (`packages/contracts/src/gate-question.ts` is the source of truth). The answer
//! carries a decision, a stable reason code and the parameters the reply text needs; the text stays in TypeScript.
//! `packages/contracts/test/gate-question.test.ts` writes `fixtures/gate/*.ndjson`; every line here must decode into
//! its type and encode back to the same JSON.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

/// What a git-state question needs of the host's surroundings.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GitStateFacts {
    pub subagent: bool,
    pub isolated: bool,
    pub peers_known: bool,
    pub orchestrator_known: bool,
}

/// A path a write tool is about to change: as the call spells it, and where it lands.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ChangedPath {
    pub path: String,
    pub target: String,
}

/// The tree an isolated child may not change.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IsolatedTreeFacts {
    pub main_tree: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scratch: Option<String>,
    pub changes: Vec<ChangedPath>,
}

/// An isolated child's shell command: where it runs, the home a `~` expands from and the tree it may not change.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct IsolatedShellFacts {
    pub cwd: String,
    pub home: String,
    pub main_tree: String,
    pub main_spelled: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scratch: Option<String>,
    /// The names set in the environment the command runs in: an assignment to one may change what a program does.
    pub env_names: Vec<String>,
    /// `CDPATH` is set to something there, so a bare `cd name` may go elsewhere than `./name`.
    pub cd_path: bool,
}

/// A path a read-only role's file call changes, as the call spells it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RoleChange {
    pub path: String,
}

/// Where a read-only role may write, and what it is about to change.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RoleFileWriteFacts {
    pub cwd: String,
    pub home: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scratch: Option<String>,
    pub agent_dir: String,
    pub temp_dir: String,
    pub tmp_folder: String,
    pub sessions_folder: String,
    pub agent_state_names: Vec<String>,
    pub agent_state_prefix: String,
    pub changes: Vec<RoleChange>,
}

/// Where Octocode keeps its state and the credentials it reads (`stateStores` in `permission/file-access.ts`), canonical.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct StateStores {
    /// The Octocode home and the agent directory: a change under them is refused, apart from the child's own worktree.
    pub homes: Vec<String>,
    /// The global agent state, the agents-communication database and the fallback folders' credential files.
    pub always: Vec<String>,
    /// The global agent state folders whose `tmp/` and `temp/` scratch is data.
    pub scratch: Vec<String>,
}

/// The curated `MEMORY.md` files (`permission/memory-files.ts`), canonical.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MemoryFiles {
    pub global_file: String,
    pub workspace_file: String,
    pub workspace_root: String,
    /// This process is a subagent: the refusal says its memory is read-only.
    pub subagent: bool,
}

/// What a shell command is, and where it writes, under a permission mode: the facts `commandWriteTargets`,
/// `shellTargetAccess` and the destructive reading read (`permission/shell/write-targets.ts`, `file-access.ts`,
/// `shell/destructive.ts`). The question's `input` is the tool input (`{ command }`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ShellModeFacts {
    /// The permission mode (`manual`, `workspace`, `full` or `bypass`).
    pub mode: String,
    /// The classes a session grant or a spawn grant already covers.
    pub grants: Vec<String>,
    pub cwd: String,
    /// `os.homedir()`.
    pub home: String,
    /// An operating-system sandbox wraps shell commands, so a command run outside it asks in every mode but `bypass`.
    pub command_sandbox: bool,
    /// The workspace root (`workspaceRoot(cwd)`), canonical; absent when the folder has no checkout of its own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
    /// This process's own isolated worktree (`ownWorktreeRoot`), canonical.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub own_worktree: Option<String>,
    /// `canonicalPath(getOctocodeHome())`: a command that names a folder holding it is read as reaching for it.
    pub octocode_home: String,
    pub stores: StateStores,
    pub memory: MemoryFiles,
    /// The places the source policy already reports as write targets, as the call spells them (absent: it could not place one).
    pub known: Vec<Option<String>>,
    /// The names set in the environment the command runs in: an assignment to one may change what a program does.
    pub env_names: Vec<String>,
    /// `CDPATH` is set to something there, so a bare `cd name` may go elsewhere than `./name`.
    pub cd_path: bool,
}

/// What a shell question decides, beyond allow, ask or refuse: the action class, what else it asks about and the places
/// the command writes.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ShellDetail {
    /// `shell`, `shell.destructive` or `shell.unsandboxed`.
    pub action: String,
    /// The command is destructive (the action is `shell.unsandboxed` with this set: both ask).
    pub destructive: bool,
    /// Classes the write targets add (`file.outside`).
    pub classes: Vec<String>,
    /// Reasons that force an ask (`shell.target`: a target the check cannot place).
    pub reasons: Vec<String>,
    /// A target the check cannot place is one that is spelled with an expansion (not one that follows a `cd` it cannot follow).
    pub dynamic: bool,
    /// A target lies in a file a later session loads (an unprotected write outside the workspace is not one).
    pub protected: bool,
    /// The places the command writes, as it spells them, for the dialog.
    pub targets: Vec<String>,
}

/// A read-only role's shell command: where the role may write (`RoleFileWriteFacts`' folders), the workspace root and the
/// folders that are throwaway outside it, and the environment the command runs in. The question's `input` is the tool input.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RoleShellFacts {
    pub cwd: String,
    pub home: String,
    /// The workspace root (`workspaceRoot(cwd) ?? path.resolve(cwd)`).
    pub root: String,
    /// `os.tmpdir()`: under home, still writable.
    pub os_tmp: String,
    /// Where the role may write outside the workspace and home: the temporary folders and devices.
    pub throwaway: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scratch: Option<String>,
    pub agent_dir: String,
    pub temp_dir: String,
    pub tmp_folder: String,
    pub sessions_folder: String,
    pub agent_state_names: Vec<String>,
    pub agent_state_prefix: String,
    pub env_names: Vec<String>,
    pub cd_path: bool,
}

/// What the host knows of a tool while planning.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PlanToolFacts {
    pub native: bool,
    pub mcp_feature: bool,
    pub mcp_read: bool,
    /// The names set in the environment a shell command runs in (an assignment to one may change what a program does);
    /// absent: this process's own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env_names: Option<Vec<String>>,
    /// `CDPATH` is set to something there; absent: this process's own.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cd_path: Option<bool>,
}

/// One question: a family of the pipeline, the call and the facts the family's rule reads.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "family", rename_all = "kebab-case")]
pub enum GateQuestion {
    GitState {
        tool: String,
        #[serde(default, skip_serializing_if = "Value::is_null")]
        input: Value,
        facts: GitStateFacts,
    },
    IsolatedTree {
        tool: String,
        #[serde(default, skip_serializing_if = "Value::is_null")]
        input: Value,
        facts: IsolatedTreeFacts,
    },
    IsolatedShell {
        tool: String,
        #[serde(default, skip_serializing_if = "Value::is_null")]
        input: Value,
        facts: IsolatedShellFacts,
    },
    RoleFileWrite {
        tool: String,
        #[serde(default, skip_serializing_if = "Value::is_null")]
        input: Value,
        facts: RoleFileWriteFacts,
    },
    PlanTool {
        tool: String,
        #[serde(default, skip_serializing_if = "Value::is_null")]
        input: Value,
        facts: PlanToolFacts,
    },
    ShellMode {
        tool: String,
        #[serde(default, skip_serializing_if = "Value::is_null")]
        input: Value,
        facts: Box<ShellModeFacts>,
    },
    RoleShell {
        tool: String,
        #[serde(default, skip_serializing_if = "Value::is_null")]
        input: Value,
        facts: Box<RoleShellFacts>,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GateDecisionClass {
    Allow,
    Ask,
    Refuse,
}

/// A fact the host still has to supply for the decision to stand; without it the call is allowed.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GateNeed {
    Peers,
    Orchestrator,
}

/// Stable reason codes; the wire names are the `GATE_CODES` of the TypeScript contract.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum GateCode {
    #[serde(rename = "git.shared-state")]
    GitSharedState,
    #[serde(rename = "git.worktree-add")]
    GitWorktreeAdd,
    #[serde(rename = "git.peer-session")]
    GitPeerSession,
    #[serde(rename = "isolated.main-tree")]
    IsolatedMainTree,
    #[serde(rename = "role.file-write")]
    RoleFileWrite,
    #[serde(rename = "plan.blocked")]
    PlanBlocked,
    #[serde(rename = "shell.state-folder")]
    ShellStateFolder,
    #[serde(rename = "shell.memory-file")]
    ShellMemoryFile,
    #[serde(rename = "shell.mode")]
    ShellMode,
    #[serde(rename = "role.shell")]
    RoleShell,
}

/// The answer: a decision, its code and parameters (absent for an allow), and the fact it may still need.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GateAnswer {
    pub decision: GateDecisionClass,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<GateCode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub needs: Option<GateNeed>,
    /// What a shell question found: the class, the added classes and reasons, the places written.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shell: Option<ShellDetail>,
}

impl GateAnswer {
    #[must_use]
    pub const fn allow() -> Self {
        Self {
            decision: GateDecisionClass::Allow,
            code: None,
            params: None,
            needs: None,
            shell: None,
        }
    }

    #[must_use]
    pub fn new(
        decision: GateDecisionClass,
        code: GateCode,
        params: &[(&str, &str)],
        needs: Option<GateNeed>,
    ) -> Self {
        Self {
            decision,
            code: Some(code),
            params: (!params.is_empty()).then(|| {
                params
                    .iter()
                    .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
                    .collect()
            }),
            needs,
            shell: None,
        }
    }

    /// The answer with a shell question's findings.
    #[must_use]
    pub fn with_shell(mut self, detail: ShellDetail) -> Self {
        self.shell = Some(detail);
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::{Path, PathBuf};

    fn fixture_dir() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/gate")
    }

    #[test]
    fn every_fixture_line_decodes_into_its_type_and_encodes_back_unchanged()
    -> Result<(), Box<dyn std::error::Error>> {
        let mut seen = 0;
        for entry in std::fs::read_dir(fixture_dir()).map_err(|error| {
            format!(
                "{}: {error}; generate it with OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1 npx vitest --run \
                 test/gate-question.test.ts (in packages/contracts)",
                fixture_dir().display()
            )
        })? {
            let path = entry?.path();
            let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
            if !name.ends_with(".ndjson") {
                continue;
            }
            for (number, line) in std::fs::read_to_string(&path)?.lines().enumerate() {
                let at = format!("{name}:{}", number + 1);
                let value: Value = serde_json::from_str(line)?;
                let again = if name.starts_with("question.") {
                    serde_json::to_value(serde_json::from_value::<GateQuestion>(value.clone())?)?
                } else {
                    serde_json::to_value(serde_json::from_value::<GateAnswer>(value.clone())?)?
                };
                assert_eq!(again, value, "{at} changes on re-encode");
                seen += 1;
            }
        }
        assert!(seen > 0, "no gate fixtures");
        Ok(())
    }
}
