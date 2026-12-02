//! 8-step `GATE_STEPS` judge (`packages/coding-agent/src/octocode/permission/judge.ts`).

use crate::file_guard::canonicalize_tool_path;
use crate::provenance::ProvenanceTracker;
use crate::read_only::{check_read_only_call, extract_patch_paths};
use octocode_core_contracts::rpc::RunCapabilityLease;
use regex::Regex;
use serde_json::Value;
use std::collections::BTreeMap;
use std::path::{Component, Path, PathBuf};
use std::sync::LazyLock;

/// Default repeat ceiling before an identical `(tool_name, canonical_args)` call is refused.
pub const DEFAULT_MAX_IDENTICAL_CALLS: u32 = 6;

/// Ordered gate steps matching TypeScript `GATE_STEPS` in `permission/judge.ts`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum GateStep {
    Loop,
    PlanMode,
    GitState,
    Reservation,
    Metadata,
    PreToolUse,
    PlanRecheck,
    Permission,
}

/// Synchronous policy verdict for a candidate tool call.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum GateDecision {
    Allow,
    Deny {
        step: GateStep,
        reason: String,
    },
    AskHost {
        step: GateStep,
        reason: String,
        execute_on_host: bool,
    },
}

const CLOUD_METADATA_HOSTS: &[&str] = &[
    "169.254.169.254",
    "metadata.google.internal",
    "metadata.goog",
    "100.100.100.200",
    "fd00:ec2::254",
];

const CREDENTIAL_FILENAMES: &[&str] = &[
    "auth.json",
    "mcp-auth.json",
    "models.json",
    ".credentials.json",
    "oauth_creds.json",
    ".netrc",
    ".npmrc",
    ".pypirc",
    ".git-credentials",
    "id_rsa",
    "id_ed25519",
    "id_ecdsa",
    "id_dsa",
];

const CREDENTIAL_DIRS: &[&str] = &[
    ".aws",
    ".ssh",
    ".gnupg",
    ".claude",
    ".codex",
    ".copilot",
    ".gemini",
    ".pi",
    ".azure",
];

static CREDENTIAL_CMD_RE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(
        r"(?mx)
        (?:^|[\s;|&(`'\x22])
        (?:
            (?:/usr/bin/)?security\s+(?:-\S+\s+)*(?:find-generic-password|find-internet-password|dump-keychain)\b |
            (?:/usr/bin/)?security\s+-i\b |
            secret-tool\s+(?:lookup|search)\b |
            (?:\S*/)?octocode\s+auth\s+print-(?:api-key|bearer-token)\b |
            (?:\S*/)?opencode\s+auth\s+export\b
        )
        ",
    )
    .ok()
});

static GIT_INVOCATION_RE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(
        r"(?m)(?:^|[\r\n]+|[;&|]\s*|\$\(\s*|`\s*)(?:\S*/)?git\b([^\r\n;&|`)]*)",
    )
    .ok()
});

fn canonical_signature(tool_name: &str, input: &Value) -> String {
    let normalized = sort_json(input);
    format!("{tool_name}\n{normalized}")
}

fn sort_json(val: &Value) -> Value {
    match val {
        Value::Object(map) => {
            let mut sorted: BTreeMap<String, Value> = BTreeMap::new();
            for (k, v) in map {
                sorted.insert(k.clone(), sort_json(v));
            }
            let mut out = serde_json::Map::with_capacity(sorted.len());
            for (k, v) in sorted {
                out.insert(k, v);
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().map(sort_json).collect()),
        other => other.clone(),
    }
}

fn hits_cloud_metadata(input: &Value) -> Option<&'static str> {
    let serialized = input.to_string().to_ascii_lowercase();
    CLOUD_METADATA_HOSTS
        .iter()
        .copied()
        .find(|host| serialized.contains(host))
}

fn is_local_read_tool(tool_name: &str) -> bool {
    matches!(tool_name, "read" | "search")
}

fn is_native_executable_tool(tool_name: &str) -> bool {
    matches!(tool_name, "read" | "search" | "file" | "bash")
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

fn expand_home_or_vendor_path(raw: &str) -> Option<PathBuf> {
    let home = home_dir()?;
    if raw == "~" || raw == "$HOME" || raw == "${HOME}" {
        return Some(home);
    }
    for prefix in ["~/", "$HOME/", "${HOME}/"] {
        if let Some(rest) = raw.strip_prefix(prefix) {
            return Some(home.join(rest));
        }
    }
    for (var_name, default_rel) in [
        ("CLAUDE_CONFIG_DIR", ".claude"),
        ("CODEX_HOME", ".codex"),
        ("XDG_DATA_HOME", ".local/share"),
    ] {
        let braced = format!("${{{var_name}}}");
        let bare = format!("${var_name}");
        if let Some(rest) = raw
            .strip_prefix(&braced)
            .or_else(|| raw.strip_prefix(&bare))
            && (rest.is_empty() || rest.starts_with('/'))
        {
            let base = std::env::var_os(var_name)
                .filter(|v| !v.is_empty())
                .map_or_else(|| home.join(default_rel), PathBuf::from);
            let tail = rest.trim_start_matches('/');
            return Some(if tail.is_empty() {
                base
            } else {
                base.join(tail)
            });
        }
    }
    None
}

fn has_shell_expansion_chars(raw: &str) -> bool {
    raw.contains('~')
        || raw.contains('$')
        || raw.contains('`')
        || raw.contains('*')
        || raw.contains('?')
        || raw.contains('[')
        || raw.contains('\0')
        || raw.contains('\n')
        || raw.contains('\r')
}

fn is_credential_target(canon_target: &Path, canon_cwd: &Path, raw_spelling: &str) -> bool {
    let raw_lower = raw_spelling.to_ascii_lowercase();
    if raw_lower.contains("$codex_home")
        || raw_lower.contains("${codex_home}")
        || raw_lower.contains("$claude_config_dir")
        || raw_lower.contains("${claude_config_dir}")
    {
        return true;
    }

    if let Some(name) = canon_target.file_name().and_then(|n| n.to_str()) {
        let lower_name = name.to_ascii_lowercase();
        if CREDENTIAL_FILENAMES.contains(&lower_name.as_str()) {
            return true;
        }
    }

    let comps: Vec<String> = canon_target
        .components()
        .filter_map(|c| match c {
            Component::Normal(s) => Some(s.to_string_lossy().to_ascii_lowercase()),
            _ => None,
        })
        .collect();

    for comp in &comps {
        if CREDENTIAL_DIRS.contains(&comp.as_str()) {
            return true;
        }
    }

    for win in comps.windows(2) {
        if matches!(
            (win[0].as_str(), win[1].as_str()),
            (".docker", "config.json")
                | (".kube", "config")
                | ("share", "opencode")
                | (".config", "opencode")
                | (".config", "gh")
                | (".config", "gcloud")
        ) {
            return true;
        }
    }

    // Home-level `~/.octocode` store (outside the active workspace's `.octocode` directory).
    if let Some(home) = home_dir() {
        let canon_home = std::fs::canonicalize(&home).unwrap_or(home);
        let home_octocode = canon_home.join(".octocode");
        if canon_target.starts_with(&home_octocode) && !canon_target.starts_with(canon_cwd) {
            return true;
        }
    }

    false
}

fn check_single_path_credential(raw_path: &str, canon_cwd: &Path) -> Option<String> {
    let trimmed = raw_path.trim().trim_matches(|c| c == '"' || c == '\'');
    if trimmed.is_empty() {
        return None;
    }
    let resolved = if let Some(expanded) = expand_home_or_vendor_path(trimmed) {
        canonicalize_tool_path(canon_cwd, &expanded)
    } else {
        canonicalize_tool_path(canon_cwd, Path::new(trimmed))
    };
    if is_credential_target(&resolved, canon_cwd, trimmed) {
        return Some(format!(
            "Credential path `{trimmed}` requires explicit host authorization."
        ));
    }
    None
}

fn detect_credential_access(tool_name: &str, input: &Value, cwd: &Path) -> Option<String> {
    let canon_cwd = canonicalize_tool_path(cwd, Path::new("."));
    match tool_name {
        "read" => {
            let p = input
                .get("path")
                .or_else(|| input.get("file_path"))
                .and_then(Value::as_str)?;
            check_single_path_credential(p, &canon_cwd)
        }
        "search" => {
            let p = input.get("path").and_then(Value::as_str)?;
            check_single_path_credential(p, &canon_cwd)
        }
        "file" => {
            if let Some(queries) = input.get("queries").and_then(Value::as_array) {
                for q in queries {
                    if let Some(p) = q.get("path").and_then(Value::as_str)
                        && let Some(hit) = check_single_path_credential(p, &canon_cwd)
                    {
                        return Some(hit);
                    }
                }
            }
            if let Some(patch) = input.get("patch").and_then(Value::as_str) {
                for p in extract_patch_paths(patch) {
                    if let Some(hit) = check_single_path_credential(&p, &canon_cwd) {
                        return Some(hit);
                    }
                }
            }
            None
        }
        "bash" => {
            let cmd = input.get("command").and_then(Value::as_str)?;
            if CREDENTIAL_CMD_RE.as_ref().is_some_and(|re| re.is_match(cmd)) {
                return Some(
                    "Credential command requires explicit host authorization.".to_owned(),
                );
            }
            for token in cmd
                .split(|c: char| {
                    c.is_whitespace() || matches!(c, ';' | '|' | '&' | '(' | ')' | '`' | '>' | '<')
                })
                .take(400)
            {
                let cleaned = token.trim_matches(|c| c == '"' || c == '\'');
                let candidate = cleaned.split_once('=').map_or(cleaned, |(_, rhs)| rhs);
                if let Some(hit) = check_single_path_credential(candidate, &canon_cwd) {
                    return Some(hit);
                }
            }
            None
        }
        _ => None,
    }
}

fn is_outside_workspace_local_read(tool_name: &str, input: &Value, cwd: &Path) -> bool {
    let raw_opt = match tool_name {
        "read" => input
            .get("path")
            .or_else(|| input.get("file_path"))
            .and_then(Value::as_str),
        "search" => input.get("path").and_then(Value::as_str),
        _ => return false,
    };
    let Some(raw) = raw_opt else {
        // `search` with no `path` scopes to `cwd` (in-workspace); `read` with no `path` fails validation locally.
        return false;
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return false;
    }
    if has_shell_expansion_chars(trimmed) {
        return true;
    }
    let canon_cwd = canonicalize_tool_path(cwd, Path::new("."));
    let canon_target = canonicalize_tool_path(&canon_cwd, Path::new(trimmed));
    !canon_target.starts_with(&canon_cwd)
}

fn collect_file_target_paths(input: &Value) -> Vec<String> {
    let mut paths = Vec::new();
    if let Some(queries) = input.get("queries").and_then(Value::as_array) {
        for q in queries {
            if let Some(p) = q.get("path").and_then(Value::as_str) {
                paths.push(p.to_owned());
            }
        }
    }
    if let Some(patch) = input.get("patch").and_then(Value::as_str) {
        paths.extend(extract_patch_paths(patch));
    }
    paths
}

fn check_subagent_git_state(
    cmd: &str,
    cwd: &Path,
    allowed_write_roots: &[String],
    read_only: bool,
) -> Option<String> {
    let regex = GIT_INVOCATION_RE.as_ref()?;
    let canon_cwd = canonicalize_tool_path(cwd, Path::new("."));
    let canon_roots: Vec<PathBuf> = allowed_write_roots
        .iter()
        .map(|r| canonicalize_tool_path(&canon_cwd, Path::new(r)))
        .collect();

    for caps in regex.captures_iter(cmd) {
        let rest_str = caps.get(1).map_or("", |m| m.as_str());
        let tokens: Vec<&str> = rest_str
            .split_whitespace()
            .map(|t| t.trim_matches(|c| c == '"' || c == '\''))
            .collect();

        let mut idx = 0;
        let mut dir_overrides: Vec<&str> = Vec::new();
        while idx < tokens.len() {
            let tok = tokens[idx];
            if tok == "-C" || tok == "--git-dir" || tok == "--work-tree" {
                if let Some(val) = tokens.get(idx + 1) {
                    dir_overrides.push(val);
                }
                idx += 2;
                continue;
            }
            if let Some(val) = tok
                .strip_prefix("-C")
                .or_else(|| tok.strip_prefix("--git-dir="))
                .or_else(|| tok.strip_prefix("--work-tree="))
                .filter(|v| !v.is_empty())
            {
                dir_overrides.push(val);
                idx += 1;
                continue;
            }
            if tok == "-c" || tok == "--config-env" || tok == "--namespace" {
                idx += 2;
                continue;
            }
            if tok.starts_with('-') {
                idx += 1;
                continue;
            }
            break;
        }

        let Some(&sub) = tokens.get(idx) else {
            continue;
        };
        let sub_args = &tokens[idx + 1..];

        // Subagents may never create nested git worktrees.
        if sub == "worktree" && sub_args.first().copied() != Some("list") {
            return Some(
                "Worktree protection: subagents may not create or remove git worktrees.".to_owned(),
            );
        }

        let is_read_only_git = matches!(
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
        ) || (matches!(sub, "branch" | "tag")
            && (sub_args.is_empty()
                || sub_args.iter().all(|a| {
                    matches!(
                        *a,
                        "-l" | "--list" | "-a" | "--all" | "-r" | "--remotes" | "--show-current"
                    )
                })))
            || (sub == "remote"
                && (sub_args.is_empty() || matches!(sub_args, ["-v"] | ["--verbose"])))
            || (matches!(sub, "stash" | "worktree" | "notes")
                && sub_args.first().copied() == Some("list"));

        if is_read_only_git {
            continue;
        }

        // Isolated worktree writers (`!allowed_write_roots.is_empty()` and `!read_only`)
        // may run local git commands inside their isolated worktree, provided no path override escapes it.
        if !canon_roots.is_empty() && !read_only {
            for dir_ov in dir_overrides {
                if has_shell_expansion_chars(dir_ov) {
                    return Some(
                        "Isolated worktree protection: git path override uses unresolved shell expansion."
                            .to_owned(),
                    );
                }
                let resolved_ov = canonicalize_tool_path(&canon_cwd, Path::new(dir_ov));
                if !canon_roots.iter().any(|root| resolved_ov.starts_with(root)) {
                    return Some(format!(
                        "Isolated worktree protection: git path `{dir_ov}` escapes allowed worktree roots."
                    ));
                }
            }
            if matches!(sub, "push" | "remote") {
                return Some(format!(
                    "Isolated worktree protection: remote `git {sub}` is blocked for subagents."
                ));
            }
            continue;
        }

        return Some(
            "Shared worktree protection: subagents may not mutate shared git state.".to_owned(),
        );
    }

    None
}

/// Stateful per-agent policy judge running the 8-step `GATE_STEPS` order.
#[derive(Clone, Debug)]
pub struct GateJudge {
    lease: RunCapabilityLease,
    cwd: PathBuf,
    scratch_roots: Vec<PathBuf>,
    plan_mode: bool,
    has_host_gate: bool,
    max_identical_calls: u32,
    call_counts: BTreeMap<String, u32>,
    provenance: ProvenanceTracker,
}

impl GateJudge {
    #[must_use]
    pub fn new(lease: RunCapabilityLease, plan_mode: bool) -> Self {
        let cwd = PathBuf::from(&lease.cwd);
        let scratch_roots = lease
            .allowed_scratch_roots
            .iter()
            .map(PathBuf::from)
            .collect();
        Self {
            lease,
            cwd,
            scratch_roots,
            plan_mode,
            has_host_gate: false,
            max_identical_calls: DEFAULT_MAX_IDENTICAL_CALLS,
            call_counts: BTreeMap::new(),
            provenance: ProvenanceTracker::new(),
        }
    }

    #[must_use]
    pub const fn with_host_gate(mut self, has_host_gate: bool) -> Self {
        self.has_host_gate = has_host_gate;
        self
    }

    pub fn set_has_host_gate(&mut self, has_host_gate: bool) {
        self.has_host_gate = has_host_gate;
    }

    pub fn set_max_identical_calls(&mut self, limit: u32) {
        self.max_identical_calls = limit.max(1);
    }

    #[must_use]
    pub const fn provenance(&self) -> &ProvenanceTracker {
        &self.provenance
    }

    pub fn provenance_mut(&mut self) -> &mut ProvenanceTracker {
        &mut self.provenance
    }

    #[must_use]
    pub fn cwd(&self) -> &Path {
        &self.cwd
    }

    /// Whether `(tool_name, input)` can be started speculatively while the assistant turn is still streaming.
    /// Restricted strictly to in-workspace, non-credential `read`/`search` calls with literal paths.
    #[must_use]
    pub fn can_early_start(&self, tool_name: &str, input: &Value, read_only_hint: bool) -> bool {
        if !read_only_hint || !is_local_read_tool(tool_name) {
            return false;
        }
        if self.plan_mode || (!self.lease.hooks.is_empty() && self.lease.hooks != "off") {
            return false;
        }
        let is_bypass =
            self.lease.permission_mode == "full" || self.lease.permission_mode.is_empty();
        if !self.lease.local_research_preauthorized && !is_bypass {
            return false;
        }
        if hits_cloud_metadata(input).is_some()
            || detect_credential_access(tool_name, input, &self.cwd).is_some()
        {
            return false;
        }
        let canon_cwd = canonicalize_tool_path(&self.cwd, Path::new("."));
        match tool_name {
            "read" => {
                let Some(raw) = input
                    .get("path")
                    .or_else(|| input.get("file_path"))
                    .and_then(Value::as_str)
                else {
                    return false;
                };
                let trimmed = raw.trim();
                if trimmed.is_empty() || has_shell_expansion_chars(trimmed) {
                    return false;
                }
                let canon_target = canonicalize_tool_path(&canon_cwd, Path::new(trimmed));
                canon_target.starts_with(&canon_cwd)
            }
            "search" => {
                if let Some(raw) = input.get("path").and_then(Value::as_str) {
                    let trimmed = raw.trim();
                    if trimmed.is_empty() || has_shell_expansion_chars(trimmed) {
                        return false;
                    }
                    let canon_target = canonicalize_tool_path(&canon_cwd, Path::new(trimmed));
                    canon_target.starts_with(&canon_cwd)
                } else {
                    true
                }
            }
            _ => false,
        }
    }

    /// Evaluate all 8 `GATE_STEPS` in strict order for `(tool_name, input)`.
    pub fn evaluate<F>(&mut self, tool_name: &str, input: &Value, reserved_by: F) -> GateDecision
    where
        F: Fn(&str) -> Option<String>,
    {
        // Step 1: Loop guard
        let sig = canonical_signature(tool_name, input);
        let count = self
            .call_counts
            .entry(sig)
            .and_modify(|c| *c = c.saturating_add(1))
            .or_insert(1);
        if *count > self.max_identical_calls {
            return GateDecision::Deny {
                step: GateStep::Loop,
                reason: format!(
                    "Loop guard: `{tool_name}` was called {count} times with identical arguments; try a different approach or report what is blocked."
                ),
            };
        }

        // Step 2: Plan mode
        if self.plan_mode && matches!(tool_name, "file" | "bash" | "memory") {
            return GateDecision::Deny {
                step: GateStep::PlanMode,
                reason: format!(
                    "Plan mode is active: `{tool_name}` mutations are blocked while planning."
                ),
            };
        }

        // Step 3: Git-state protection for subagents
        if !self.lease.agent_id.is_empty() && tool_name == "bash" {
            let cmd = input.get("command").and_then(Value::as_str).unwrap_or("");
            if let Some(git_refusal) = check_subagent_git_state(
                cmd,
                &self.cwd,
                &self.lease.allowed_write_roots,
                self.lease.read_only,
            ) {
                return GateDecision::Deny {
                    step: GateStep::GitState,
                    reason: git_refusal,
                };
            }
        }

        // Step 4: Team file reservations (`queries` + `patch` including `*** Move to:`)
        if tool_name == "file" {
            for p in collect_file_target_paths(input) {
                if let Some(holder) = reserved_by(&p) {
                    return GateDecision::Deny {
                        step: GateStep::Reservation,
                        reason: format!("Path `{p}` is reserved by {holder}."),
                    };
                }
            }
        }

        // Step 5: Cloud metadata SSRF check (unconditional across all modes)
        if let Some(host) = hits_cloud_metadata(input) {
            return GateDecision::Deny {
                step: GateStep::Metadata,
                reason: format!(
                    "Cloud metadata address `{host}` is blocked in every mode to prevent credential exfiltration."
                ),
            };
        }

        // Step 6 & 7: PreToolUse hooks -> delegate to host when hooks are active
        if !self.lease.hooks.is_empty() && self.lease.hooks != "off" {
            return GateDecision::AskHost {
                step: GateStep::PreToolUse,
                reason: "PreToolUse hooks active on host".to_owned(),
                execute_on_host: !is_native_executable_tool(tool_name),
            };
        }

        // Step 8: Permission table (read-only role -> credentials -> provenance -> host/native execution)
        if self.lease.read_only
            && let Some(reason) =
                check_read_only_call(tool_name, input, &self.cwd, &self.scratch_roots)
        {
            return GateDecision::Deny {
                step: GateStep::Permission,
                reason,
            };
        }

        let is_bypass =
            self.lease.permission_mode == "full" || self.lease.permission_mode.is_empty();

        // Credential stores (`auth.json`, `mcp-auth.json`, `models.json`, `.aws`, `.ssh`, `.netrc`,
        // `.claude`, `.codex`, vendor credential stores): delegate to host when a host gate is attached,
        // and NEVER allow without a host gate.
        if let Some(cred_reason) = detect_credential_access(tool_name, input, &self.cwd) {
            if self.has_host_gate {
                return GateDecision::AskHost {
                    step: GateStep::Permission,
                    reason: cred_reason,
                    execute_on_host: !is_native_executable_tool(tool_name),
                };
            }
            return GateDecision::Deny {
                step: GateStep::Permission,
                reason: cred_reason,
            };
        }

        if let Some(why) = self.provenance.check_escalation(tool_name) && !is_bypass {
            return GateDecision::AskHost {
                step: GateStep::Permission,
                reason: why,
                execute_on_host: !is_native_executable_tool(tool_name),
            };
        }

        if !is_native_executable_tool(tool_name) {
            return GateDecision::AskHost {
                step: GateStep::Permission,
                reason: format!("Delegate host tool `{tool_name}`"),
                execute_on_host: true,
            };
        }

        if is_local_read_tool(tool_name) {
            let outside_workspace = is_outside_workspace_local_read(tool_name, input, &self.cwd);
            if outside_workspace {
                if self.has_host_gate || !is_bypass {
                    return GateDecision::AskHost {
                        step: GateStep::Permission,
                        reason: format!(
                            "Outside-workspace `{tool_name}` requires host gate approval"
                        ),
                        execute_on_host: false,
                    };
                }
                if self.lease.local_research_preauthorized {
                    return GateDecision::Allow;
                }
                return GateDecision::Deny {
                    step: GateStep::Permission,
                    reason: format!(
                        "Outside-workspace `{tool_name}` is blocked without host gate or preauthorized local research."
                    ),
                };
            }
            if self.lease.local_research_preauthorized || is_bypass {
                return GateDecision::Allow;
            }
            return GateDecision::AskHost {
                step: GateStep::Permission,
                reason: format!(
                    "Permission mode `{}` requires approval for `{tool_name}`",
                    self.lease.permission_mode
                ),
                execute_on_host: false,
            };
        }

        if tool_name == "bash" {
            if self.has_host_gate || !is_bypass {
                return GateDecision::AskHost {
                    step: GateStep::Permission,
                    reason: "Shell execution requires host gate authorization".to_owned(),
                    execute_on_host: false,
                };
            }
            if !self.lease.agent_id.is_empty()
                && !self.lease.read_only
                && self.lease.allowed_write_roots.is_empty()
            {
                return GateDecision::AskHost {
                    step: GateStep::Reservation,
                    reason: "Shared-checkout pooled writer requires host gate check for `bash`"
                        .to_owned(),
                    execute_on_host: false,
                };
            }
            return GateDecision::Allow;
        }

        // Non-isolated pooled subagent writers must check the host gate on `file` calls
        // so plan-mode refusals, loop guards, and team peer reservations are enforced before disk writes.
        if !self.lease.agent_id.is_empty()
            && !self.lease.read_only
            && self.lease.allowed_write_roots.is_empty()
            && tool_name == "file"
        {
            return GateDecision::AskHost {
                step: GateStep::Reservation,
                reason: "Shared-checkout pooled writer requires host gate check for `file`"
                    .to_owned(),
                execute_on_host: false,
            };
        }

        if is_bypass {
            return GateDecision::Allow;
        }

        GateDecision::AskHost {
            step: GateStep::Permission,
            reason: format!(
                "Permission mode `{}` requires approval for `{tool_name}`",
                self.lease.permission_mode
            ),
            execute_on_host: false,
        }
    }
}
