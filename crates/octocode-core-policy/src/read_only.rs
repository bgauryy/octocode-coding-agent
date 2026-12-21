//! Read-only profile guard (`packages/coding-agent/src/octocode/permission/read-only-role.ts`).

use crate::file_guard::canonicalize_tool_path;
use crate::fold_name::fold_name;
use crate::paths::{canonical_path, is_within, resolve_tool_path};
use octocode_core_contracts::gate::RoleFileWriteFacts;
use serde_json::Value;
use std::path::{Path, PathBuf};

const EVENT_VIEW: &str = "agents.txt";

pub(crate) fn refusal(what: &str) -> String {
    format!(
        "{what} is refused: this is a read-only role. Investigate and report; write only your scratch folder, `.octocode/agent/temp/`, `.octocode/agent/tmp/`, a topic's `.octocode/agent/<topic>/tmp/` or a Markdown doc under `.octocode/agent/` (not its state, `worktrees/` or `MEMORY.md`)."
    )
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("USERPROFILE")
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
        })
}

fn expand_home_spelling(raw: &str) -> Option<PathBuf> {
    let home = home_dir()?;
    if raw == "~" || raw == "$HOME" || raw == "${HOME}" {
        return Some(home);
    }
    for prefix in ["~/", "$HOME/", "${HOME}/"] {
        if let Some(rest) = raw.strip_prefix(prefix) {
            return Some(home.join(rest));
        }
    }
    None
}

fn has_unresolved_shell_expansion(raw: &str) -> bool {
    if expand_home_spelling(raw).is_some() {
        let stripped = raw
            .strip_prefix("${HOME}")
            .or_else(|| raw.strip_prefix("$HOME"))
            .or_else(|| raw.strip_prefix('~'))
            .unwrap_or(raw);
        return stripped.contains('$')
            || stripped.contains('`')
            || stripped.contains('*')
            || stripped.contains('?')
            || stripped.contains('[');
    }
    raw.starts_with('~')
        || raw.contains('$')
        || raw.contains('`')
        || raw.contains('*')
        || raw.contains('?')
        || raw.contains('[')
}

/// Where a path a file tool names lands: `canonicalPath(resolveToolPath(cwd, raw))`.
pub(crate) fn resolve_tool_target(canon_cwd: &Path, raw: &str) -> PathBuf {
    canonical_path(&resolve_tool_path(
        &canon_cwd.to_string_lossy(),
        raw,
        &home_dir_or_empty(),
    ))
}

fn home_dir_or_empty() -> PathBuf {
    crate::paths::home_dir()
}

/// The folders a role may write, as the facts of `role_may_write`, for a working directory and its scratch folder: the
/// workspace's agent folder is the working directory's (this judge is not told the checkout's root).
fn role_facts_for(canon_cwd: &Path, scratch: Option<&Path>) -> RoleFileWriteFacts {
    let agent = canon_cwd.join(".octocode").join("agent");
    let mut names: Vec<String> = crate::shell::agent_state_names();
    names.sort();
    RoleFileWriteFacts {
        cwd: canon_cwd.to_string_lossy().into_owned(),
        home: home_dir_or_empty().to_string_lossy().into_owned(),
        scratch: scratch.map(|dir| dir.to_string_lossy().into_owned()),
        agent_dir: agent.to_string_lossy().into_owned(),
        temp_dir: agent.join("temp").to_string_lossy().into_owned(),
        tmp_folder: "tmp".to_owned(),
        sessions_folder: "sessions".to_owned(),
        agent_state_names: names,
        agent_state_prefix: EVENT_VIEW.to_owned(),
        changes: Vec::new(),
    }
}

/// Whether a read-only role may write `target` (canonical) in the folders of `canon_cwd` and `allowed_scratch_roots`: the
/// one role rule (`role_may_write`), with its facts made from where this judge runs.
pub(crate) fn may_write_resolved(
    target: &Path,
    canon_cwd: &Path,
    allowed_scratch_roots: &[PathBuf],
) -> bool {
    // Never treat `$HOME/.octocode/agent` as a repository `.octocode/agent` scratch area.
    if let Some(home) = home_dir() {
        let canon_home = std::fs::canonicalize(&home).unwrap_or(home);
        if canon_cwd == canon_home
            && !allowed_scratch_roots
                .iter()
                .any(|scratch| is_within(target, scratch))
        {
            return false;
        }
    }
    let mut scratches: Vec<Option<&Path>> = allowed_scratch_roots
        .iter()
        .map(|dir| Some(dir.as_path()))
        .collect();
    scratches.push(None);
    scratches
        .into_iter()
        .any(|scratch| role_may_write(target, &role_facts_for(canon_cwd, scratch)))
}

/// Check whether a read-only role may write `target_raw` relative to `cwd`.
#[must_use]
pub fn may_write_in_read_only(
    target_raw: &Path,
    cwd: &Path,
    allowed_scratch_roots: &[PathBuf],
) -> bool {
    let raw_str = target_raw.to_string_lossy();
    if has_unresolved_shell_expansion(&raw_str) {
        return false;
    }
    let canon_cwd = canonicalize_tool_path(cwd, Path::new("."));
    let target = resolve_tool_target(&canon_cwd, &raw_str);
    may_write_resolved(&target, &canon_cwd, allowed_scratch_roots)
}

pub(crate) fn extract_patch_paths(patch: &str) -> Vec<String> {
    let mut paths = Vec::new();
    for line in patch.lines() {
        for prefix in [
            "*** Add File: ",
            "*** Update File: ",
            "*** Delete File: ",
            "*** Move to: ",
        ] {
            if let Some(rest) = line.strip_prefix(prefix) {
                let trimmed = rest.trim();
                if !trimmed.is_empty() {
                    paths.push(trimmed.to_owned());
                }
            }
        }
    }
    paths
}

/// Return `Some(refusal)` when a read-only agent is forbidden from running `(tool_name, input)`.
#[must_use]
pub fn check_read_only_call(
    tool_name: &str,
    input: &Value,
    cwd: &Path,
    allowed_scratch_roots: &[PathBuf],
) -> Option<String> {
    match tool_name {
        // The operations that read are `gate-lists.json` `planMode.readOps`, the table plan mode reads too.
        "memory" => (!crate::shell::plan_native_read(tool_name, input))
            .then(|| refusal("Saving shared memory")),
        "backlogPlan" => (!crate::shell::plan_native_read(tool_name, input))
            .then(|| refusal("Filing or editing backlog items")),
        "coordinate" => (!crate::shell::plan_native_read(tool_name, input))
            .then(|| refusal("Reserving or managing team state")),
        "models" => (!crate::shell::plan_native_read(tool_name, input))
            .then(|| refusal("Running live provider checks")),
        "notify" => crate::shell::notify_commands(input)
            .into_iter()
            .find_map(|command| {
                crate::shell::bash_refusal(
                    &serde_json::json!({ "command": command }),
                    cwd,
                    allowed_scratch_roots,
                )
            }),
        // `edit` takes `queries` only; `file` takes `queries` or `patch`.
        "file" | "edit" => {
            let mut target_paths = Vec::new();
            if let Some(queries) = input.get("queries").and_then(Value::as_array) {
                if queries.is_empty() {
                    return Some(refusal("An empty file change"));
                }
                for query in queries {
                    let Some(p) = query.get("path").and_then(Value::as_str) else {
                        return Some(refusal("A change that names no readable path"));
                    };
                    target_paths.push(p.to_owned());
                }
            } else if let Some(patch) = input.get("patch").and_then(Value::as_str) {
                target_paths = extract_patch_paths(patch);
                if target_paths.is_empty() {
                    return Some(refusal("A patch that names no readable path"));
                }
            } else {
                return Some(refusal("A change that names no readable path"));
            }

            for rel_or_abs in target_paths {
                if !may_write_in_read_only(Path::new(&rel_or_abs), cwd, allowed_scratch_roots) {
                    return Some(refusal(&format!("Changing {rel_or_abs}")));
                }
            }
            None
        }
        "bash" => crate::shell::bash_refusal(input, cwd, allowed_scratch_roots),
        _ => None,
    }
}

/// Whether a read-only role may write `target` (canonical): its scratch folder, the workspace's `temp` folder (outside its
/// sessions), a `tmp` folder under the agent folder or a topic's, or a Markdown doc under the agent folder outside Octocode's
/// state, checkouts and `MEMORY.md` (`mayWrite` in `permission/read-only-role.ts`).
pub(crate) fn role_may_write(target: &Path, facts: &RoleFileWriteFacts) -> bool {
    // A folder counts only when it is already canonical: a link on the way would put it somewhere else.
    let canonical_as_spelled = |dir: &str| canonical_path(Path::new(dir)).to_string_lossy() == dir;
    if let Some(scratch) = facts.scratch.as_deref().filter(|dir| !dir.is_empty())
        && canonical_as_spelled(scratch)
        && is_within(target, Path::new(scratch))
    {
        return true;
    }
    let lower = |path: &Path| path.to_string_lossy().to_lowercase();
    let temp = Path::new(&facts.temp_dir);
    if canonical_as_spelled(&facts.temp_dir) && is_within(target, temp) {
        let sessions = temp.join(&facts.sessions_folder);
        return !is_within(Path::new(&lower(target)), Path::new(&lower(&sessions)));
    }
    let agent = Path::new(&facts.agent_dir);
    if !canonical_as_spelled(&facts.agent_dir) || !is_within(target, agent) {
        return false;
    }
    let relative = target.strip_prefix(agent).unwrap_or(Path::new(""));
    let mut parts = relative
        .components()
        .map(|part| part.as_os_str().to_string_lossy().into_owned());
    let entry = parts.next().unwrap_or_default();
    let second = parts.next();
    let name = fold_name(&entry);
    if facts.agent_state_names.contains(&name) || name.starts_with(&facts.agent_state_prefix) {
        return false;
    }
    let is_tmp = |part: &str| part.to_lowercase() == facts.tmp_folder;
    if is_tmp(&entry) || second.as_deref().is_some_and(is_tmp) {
        return true;
    }
    lower(target).ends_with(".md")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// `fixtures/tool-ops.json`: the operations TypeScript's tool schemas declare and the ones it calls reads.
    const TOOL_OPS: &str = include_str!("../fixtures/tool-ops.json");

    fn fixture() -> Value {
        serde_json::from_str(TOOL_OPS).expect("tool-ops.json parses")
    }

    fn strings(value: &Value) -> Vec<&str> {
        value
            .as_array()
            .expect("an array")
            .iter()
            .map(|item| item.as_str().expect("a string"))
            .collect()
    }

    #[test]
    fn plan_mode_reads_exactly_the_operations_typescript_calls_reads() {
        let fixture = fixture();
        for (tool, entry) in fixture["tools"].as_object().expect("tools") {
            let reads = strings(&entry["reads"]);
            for op in strings(&entry["ops"]) {
                assert_eq!(
                    crate::shell::plan_native_read(tool, &json!({ "op": op })),
                    reads.contains(&op),
                    "plan mode {tool} {op}"
                );
            }
        }
    }

    #[test]
    fn the_read_only_role_reads_exactly_the_operations_typescript_calls_reads() {
        let fixture = fixture();
        let cwd = Path::new("/");
        for tool in ["memory", "backlogPlan"] {
            let entry = &fixture["tools"][tool];
            let reads = strings(&entry["reads"]);
            for op in strings(&entry["ops"]) {
                assert_eq!(
                    check_read_only_call(tool, &json!({ "op": op }), cwd, &[]).is_none(),
                    reads.contains(&op),
                    "read-only {tool} {op}"
                );
            }
        }
    }

    #[test]
    fn the_read_only_role_ignores_fields_and_operations_no_schema_declares() {
        let cwd = Path::new("/");
        for input in [json!({ "action": "get" }), json!({ "op": "read" })] {
            assert!(
                check_read_only_call("memory", &input, cwd, &[]).is_some(),
                "{input}"
            );
        }
    }

    #[test]
    fn the_shell_tool_names_are_the_ones_typescript_lists() {
        let fixture = fixture();
        let names = strings(&fixture["shellTools"]);
        for name in &names {
            assert!(crate::gate_question::is_shell_tool(name), "{name}");
        }
        assert!(!crate::gate_question::is_shell_tool("powershell_exec"));
    }

    #[test]
    fn read_only_checks_coordinate_models_and_batch_notify_commands() {
        let cwd = Path::new("/");
        assert!(check_read_only_call("coordinate", &json!({ "action": "list" }), cwd, &[]).is_none());
        assert!(check_read_only_call("coordinate", &json!({ "action": "changes" }), cwd, &[]).is_none());
        assert!(check_read_only_call("coordinate", &json!({ "action": "lock" }), cwd, &[]).is_some());
        assert!(check_read_only_call("coordinate", &json!({ "action": "unlock" }), cwd, &[]).is_some());
        assert!(check_read_only_call("models", &json!({}), cwd, &[]).is_none());
        assert!(check_read_only_call("models", &json!({ "check": true }), cwd, &[]).is_some());
        assert!(
            check_read_only_call(
                "notify",
                &json!({
                    "op": "on",
                    "items": [
                        { "event": "check.result", "filter": { "command": "ls" } },
                        { "event": "check.result", "filter": { "command": "rm -rf /tmp/x" } },
                    ]
                }),
                cwd,
                &[]
            )
            .is_some()
        );
    }
}
