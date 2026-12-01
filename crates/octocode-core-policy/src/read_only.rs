//! Read-only profile guard (`packages/coding-agent/src/octocode/permission/read-only-role.ts`).

use crate::file_guard::canonicalize_tool_path;
use regex::Regex;
use serde_json::Value;
use std::path::{Component, Path, PathBuf};
use std::sync::LazyLock;

const PROTECTED_AGENT_ENTRIES: &[&str] = &[
    "state",
    "worktrees",
    "memory.md",
    "hooks",
    "rules",
    "skills",
    "agents",
    "commands",
];

static SHELL_MUTATION_RE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(
        r"(?x)
        (?:^|[;&|]\s*|\$\(\s*|`\s*)
        (?:
            rm|mv|cp|chmod|chown|truncate|dd|patch|install|
            npm\s+(?:install|i|add|remove|publish)|
            yarn\s+(?:add|remove|install|publish)|
            pnpm\s+(?:add|remove|install|publish)|
            cargo\s+(?:add|remove|publish)|
            gh\s+(?:pr\s+(?:create|merge|close|edit)|issue\s+(?:create|close|edit)|repo\s+(?:create|delete))|
            octocode
        )\b
        ",
    )
    .ok()
});

static SHELL_INPLACE_RE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"(?:^|[;&|]\s*)(?:sed|perl)\s+[^|;&]*\s-i\b").ok());

static GIT_CMD_RE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"(?:^|[;&|]\s*)git\s+([A-Za-z0-9_-]+)(?:\s+([^;&|]*))?").ok());

static REDIRECT_RE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"(?:^|[^0-9>&])(?:>>?|1>>?|2>>?)\s*([^\s;&|]+)").ok());

fn refusal(what: &str) -> String {
    format!(
        "{what} is refused: this is a read-only role. Investigate and report; write only your scratch folder, `.octocode/agent/temp/`, `.octocode/agent/tmp/`, a topic's `.octocode/agent/<topic>/tmp/` or a Markdown doc under `.octocode/agent/` (not its state, `worktrees/` or `MEMORY.md`)."
    )
}

fn is_throwaway_os_target(target: &Path) -> bool {
    let raw = target.to_string_lossy();
    if raw == "/dev/null" || raw.starts_with("/dev/fd/") {
        return true;
    }
    let tmp = std::env::temp_dir();
    let canon_tmp = std::fs::canonicalize(&tmp).unwrap_or(tmp);
    target.starts_with(&canon_tmp)
        || target.starts_with("/tmp")
        || target.starts_with("/private/tmp")
        || target.starts_with("/var/tmp")
        || target.starts_with("/private/var/tmp")
}

/// Check whether a read-only role may write `target_raw` relative to `cwd`.
#[must_use]
pub fn may_write_in_read_only(
    target_raw: &Path,
    cwd: &Path,
    allowed_scratch_roots: &[PathBuf],
) -> bool {
    let canon_cwd = canonicalize_tool_path(cwd, Path::new("."));
    let target = canonicalize_tool_path(&canon_cwd, target_raw);

    for scratch in allowed_scratch_roots {
        let canon_scratch = canonicalize_tool_path(&canon_cwd, scratch);
        if target.starts_with(&canon_scratch) {
            return true;
        }
    }

    let agent_dir = canon_cwd.join(".octocode").join("agent");
    let temp_dir = agent_dir.join("temp");
    if target.starts_with(&temp_dir) {
        let sessions_dir = temp_dir.join("sessions");
        return !target.starts_with(&sessions_dir);
    }

    if let Ok(rel) = target.strip_prefix(&agent_dir) {
        let parts: Vec<String> = rel
            .components()
            .filter_map(|c| match c {
                Component::Normal(s) => Some(s.to_string_lossy().to_ascii_lowercase()),
                _ => None,
            })
            .collect();
        let Some(first) = parts.first() else {
            return false;
        };
        if PROTECTED_AGENT_ENTRIES.contains(&first.as_str()) {
            return false;
        }
        if first == "tmp" || parts.get(1).is_some_and(|s| s == "tmp") {
            return true;
        }
        return target
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("md"));
    }

    false
}

fn extract_patch_paths(patch: &str) -> Vec<String> {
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

fn check_git_subcommands(command: &str) -> Option<String> {
    if command.contains("--git-dir")
        || command.contains("--work-tree")
        || command.contains("git -c ")
    {
        return Some(refusal("`git` with repository config/path overrides"));
    }
    let regex = GIT_CMD_RE.as_ref()?;
    for caps in regex.captures_iter(command) {
        let sub = caps.get(1).map_or("", |m| m.as_str());
        let args = caps.get(2).map_or("", |m| m.as_str()).trim();
        let read_only_sub = matches!(
            sub,
            "status"
                | "log"
                | "diff"
                | "show"
                | "blame"
                | "grep"
                | "ls-files"
                | "ls-tree"
                | "rev-parse"
                | "rev-list"
                | "describe"
                | "shortlog"
                | "cat-file"
                | "show-ref"
        );
        if read_only_sub {
            continue;
        }
        let list_only = match sub {
            "branch" | "tag" => {
                args.is_empty()
                    || args == "-l"
                    || args.starts_with("--list")
                    || args == "-a"
                    || args == "-r"
            }
            "remote" => args.is_empty() || args == "-v" || args == "--verbose",
            "stash" | "worktree" => args == "list" || args.starts_with("list "),
            _ => false,
        };
        if !list_only {
            return Some(refusal(&format!("`git {sub}`")));
        }
    }
    None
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
        "memory" => {
            let op = input
                .get("action")
                .or_else(|| input.get("op"))
                .and_then(Value::as_str);
            if !matches!(op, Some("get" | "list" | "read" | "search")) {
                return Some(refusal("Saving shared memory"));
            }
            None
        }
        "backlogPlan" => {
            let op = input.get("op").and_then(Value::as_str);
            if !matches!(op, Some("list" | "stat")) {
                return Some(refusal("Filing or editing backlog items"));
            }
            None
        }
        "file" => {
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
        "bash" => {
            let cmd = input.get("command").and_then(Value::as_str).unwrap_or("");
            if SHELL_INPLACE_RE.as_ref().is_some_and(|re| re.is_match(cmd)) {
                return Some(refusal("In-place file editing (`-i`) from the shell"));
            }
            if let Some(re) = SHELL_MUTATION_RE.as_ref()
                && let Some(m) = re.find(cmd)
            {
                return Some(refusal(&format!("`{}`", m.as_str().trim())));
            }
            if let Some(git_refusal) = check_git_subcommands(cmd) {
                return Some(git_refusal);
            }
            if let Some(re) = REDIRECT_RE.as_ref() {
                let canon_cwd = canonicalize_tool_path(cwd, Path::new("."));
                for caps in re.captures_iter(cmd) {
                    let raw_target = caps
                        .get(1)
                        .map_or("", |m| m.as_str())
                        .trim_matches(|c| c == '"' || c == '\'');
                    if raw_target.starts_with('&') {
                        continue;
                    }
                    let resolved = canonicalize_tool_path(&canon_cwd, Path::new(raw_target));
                    if !is_throwaway_os_target(&resolved)
                        && !may_write_in_read_only(
                            Path::new(raw_target),
                            cwd,
                            allowed_scratch_roots,
                        )
                    {
                        return Some(refusal(&format!("Redirecting output to {raw_target}")));
                    }
                }
            }
            None
        }
        _ => None,
    }
}
