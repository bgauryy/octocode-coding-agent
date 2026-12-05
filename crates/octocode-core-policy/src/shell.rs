//! Shell command classification, ported from the TypeScript permission judge so that Rust decides as it does
//! (`packages/coding-agent/src/octocode/permission/`): a real bash parse (tree-sitter), the same lists (loaded from
//! `fixtures/shell-tables.json`, which the TypeScript corpus writer generates) and the same rules.

pub mod api;
mod arithmetic;
mod ast;
mod awk;
mod classify;
mod clearable;
mod commands;
mod cwd;
mod destinations;
mod destructive;
mod environment;
mod forms;
mod git_forms;
mod git_programs;
mod git_state;
mod isolated;
mod landing;
mod loops;
mod modes;
mod mutation;
mod readers;
mod reservation;
mod role;
mod role_exec;
mod sed;
mod stores;
mod syntax;
mod tables;
mod variables;
mod words;
mod writers;

pub(crate) use environment::with_environment;
pub(crate) use git_state::{discards_work, git_state_mutation, is_worktree_add};
pub(crate) use isolated::{Isolation, ShellRefusal};
pub(crate) use modes::{Refusal as ShellRefusalKind, encoded_powershell, shell_mode};
pub(crate) use mutation::home_spelling;
pub(crate) use readers::read_only_command;
pub(crate) use role::{RoleShellRefusal, bash_refusal, role_shell_refusal};

/// The entries directly under `.octocode/agent/` that are not data, folded: Octocode's private state and what a later session loads from it (`agentDirStateFacts`).
pub(crate) fn agent_state_names() -> Vec<String> {
    tables::TABLES
        .agent_state_names
        .iter()
        .chain(tables::TABLES.agent_not_data_names.iter())
        .cloned()
        .collect()
}

/// PowerShell reading: the bash reading, plus a refusal of syntax only PowerShell has.
pub(crate) fn shell_read_only_powershell(command: &str) -> bool {
    read_only_command(command, true)
}

use serde_json::Value;

/// The shell command a `wait` call carries (`shared/until-command.ts`), or `None`.
fn until_command(input: &Value) -> Option<&str> {
    input
        .get("filter")?
        .get("command")?
        .as_str()
        .filter(|command| !command.trim().is_empty())
}

/// Whether a native tool other than the shell ones only reads on this call (`plan/gate.ts`): an `archive` call with no
/// operation or a reading one, a `memory` read (its operation is required), a research or question tool, a backlog read.
/// An operation that is not a string is no read.
pub(crate) fn plan_native_read(tool_name: &str, input: &Value) -> bool {
    let lists = &tables::LISTS.plan_mode;
    let op = input.get("op");
    let reads = |ops: &[String]| {
        op.and_then(Value::as_str)
            .is_some_and(|op| ops.iter().any(|read| read == op))
    };
    match tool_name {
        // An `archive` call without an operation lists.
        "archive" => op.is_none() || lists.read_ops.get(tool_name).is_some_and(|ops| reads(ops)),
        name => {
            lists.reads.contains(name) || lists.read_ops.get(name).is_some_and(|ops| reads(ops))
        }
    }
}

/// The shell command a `notify` call waits on, if any (`shared/until-command.ts`).
pub(crate) fn notify_command(input: &Value) -> Option<&str> {
    until_command(input)
}

/// Whether `intent` of the MCP feature's own tool reports on this session's servers (`mcp` tool: `list`, `tools`...).
pub(crate) fn plan_mcp_manage_read(tool_name: &str, input: &Value) -> bool {
    let manage = &tables::LISTS.plan_mode.mcp_manage;
    tool_name == manage.tool
        && input
            .get("intent")
            .and_then(Value::as_str)
            .is_some_and(|intent| manage.reads.contains(intent))
}

/// Whether plan mode lets a `bash` call run: a foreground command (not PowerShell, not a background job) made only of
/// read-only programs (`plan/gate.ts` `readOnlyShell`, `permission/shell/plan-reads.ts`).
pub(crate) fn plan_may_run_bash(input: &Value) -> bool {
    let Some(command) = input.get("command").and_then(Value::as_str) else {
        return false;
    };
    input.get("type").and_then(Value::as_str) != Some("powershell")
        && input.get("background") != Some(&Value::Bool(true))
        && read_only_command(command, false)
}

#[cfg(test)]
mod tests {
    use super::plan_may_run_bash;
    use serde_json::json;

    #[test]
    fn plan_mode_runs_only_foreground_read_only_bash() {
        assert!(plan_may_run_bash(&json!({ "command": "git log | head" })));
        assert!(!plan_may_run_bash(&json!({ "command": "rm a" })));
        assert!(!plan_may_run_bash(
            &json!({ "command": "ls", "background": true })
        ));
        assert!(!plan_may_run_bash(
            &json!({ "command": "ls", "type": "powershell" })
        ));
        assert!(!plan_may_run_bash(&json!({ "command": 5 })));
        assert!(!plan_may_run_bash(&json!({})));
    }
}
