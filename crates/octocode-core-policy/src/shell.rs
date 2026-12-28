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
mod find_delete;
mod forms;
mod git_forms;
mod git_programs;
mod git_state;
mod isolated;
mod landing;
mod loops;
mod modes;
mod mutation;
mod publish;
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

pub(crate) use destructive::removal_roots;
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

/// The shell commands a `notify` call waits on (`shared/until-command.ts`), in order.
pub(crate) fn notify_commands(input: &Value) -> Vec<&str> {
    fn command_of(entry: &Value) -> Option<&str> {
        entry
            .get("filter")?
            .get("command")?
            .as_str()
            .filter(|command| !command.trim().is_empty())
    }
    let mut commands = Vec::new();
    if let Some(command) = command_of(input) {
        commands.push(command);
    }
    if let Some(items) = input.get("items").and_then(Value::as_array) {
        for item in items {
            if let Some(command) = command_of(item) {
                commands.push(command);
            }
        }
    }
    commands
}

/// Whether a native tool other than the shell ones only reads on this call (`plan/gate.ts`): an `archive` call with no
/// operation or a reading one, a `memory` or `configuration` read, `coordinate` `list`/`changes`, `models` without
/// `check: true`, a research or question tool, or a backlog read. An operation that is not a string is no read.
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
        "coordinate" => matches!(
            input.get("action").and_then(Value::as_str),
            Some("list" | "changes")
        ),
        "models" => input
            .get("check")
            .is_none_or(|value| value == &Value::Bool(false)),
        name => {
            lists.reads.contains(name) || lists.read_ops.get(name).is_some_and(|ops| reads(ops))
        }
    }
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
pub(crate) fn touch_static_regexes() {
    arithmetic::touch_static_regexes();
    awk::touch_static_regexes();
    commands::touch_static_regexes();
    cwd::touch_static_regexes();
    destinations::touch_static_regexes();
    destructive::touch_static_regexes();
    environment::touch_static_regexes();
    find_delete::touch_static_regexes();
    forms::touch_static_regexes();
    git_forms::touch_static_regexes();
    git_state::touch_static_regexes();
    landing::touch_static_regexes();
    modes::touch_static_regexes();
    mutation::touch_static_regexes();
    readers::touch_static_regexes();
    reservation::touch_static_regexes();
    role_exec::touch_static_regexes();
    sed::touch_static_regexes();
    syntax::touch_static_regexes();
    words::touch_static_regexes();
    writers::touch_static_regexes();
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
