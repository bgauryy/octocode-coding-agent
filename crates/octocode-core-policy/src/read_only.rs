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
        r"(?mx)
        (?:^|[\r\n]+|[;&|]\s*|\$\(\s*|`\s*)
        (?:
            rm|unlink|rmdir|mv|cp|chmod|chown|chgrp|truncate|dd|patch|install|ln|sponge|
            sqlite3|wget|ssh|scp|sftp|rsync|
            python(?:2|3(?:\.\d+)?)?|node|nodejs|deno|bun|tsx|ts-node|ruby|perl|php|lua|luajit|
            sh|bash|zsh|dash|fish|ksh|csh|tcsh|pwsh|powershell|
            npm\s+(?:install|i|add|remove|uninstall|publish|ci|update)|
            yarn\s+(?:add|remove|install|publish|up)|
            pnpm\s+(?:add|remove|install|publish|update)|
            cargo\s+(?:add|remove|publish|install)|
            gh\s+(?:pr\s+(?:create|merge|close|edit|reopen|ready|review|comment)|issue\s+(?:create|close|edit|delete|reopen|comment)|repo\s+(?:create|delete|edit|fork|rename|archive)|release\s+(?:create|delete|edit|upload))|
            octocode
        )\b
        ",
    )
    .ok()
});

static SHELL_INPLACE_RE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"(?m)(?:^|[\r\n]+|[;&|]\s*)(?:sed|gsed|perl)\s+[^|;&\r\n]*(?:\s-[A-Za-z]*i|--in-place\b)")
        .ok()
});

static GIT_CMD_RE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(
        r"(?m)(?:^|[\r\n]+|[;&|]\s*)git\s+(?:(?:-C\s+\S+|--no-pager|-P)\s+)*([A-Za-z0-9_-]+)(?:\s+([^;&|\r\n]*))?",
    )
    .ok()
});

static REDIRECT_RE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"(?m)(?:^|[^0-9>&])(?:&>>?|>\||<>|[0-9]*>>?)\s*([^\s;&|\r\n]+)").ok()
});

fn refusal(what: &str) -> String {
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

fn is_under_home(target: &Path) -> bool {
    let Some(home) = home_dir() else {
        return false;
    };
    let canon_home = std::fs::canonicalize(&home).unwrap_or(home);
    target.starts_with(&canon_home) && !is_throwaway_os_target(target)
}

fn resolve_shell_or_tool_path(canon_cwd: &Path, raw: &str) -> PathBuf {
    if let Some(expanded) = expand_home_spelling(raw) {
        canonicalize_tool_path(canon_cwd, &expanded)
    } else {
        canonicalize_tool_path(canon_cwd, Path::new(raw))
    }
}

fn may_write_resolved(
    target: &Path,
    canon_cwd: &Path,
    allowed_scratch_roots: &[PathBuf],
) -> bool {
    for scratch in allowed_scratch_roots {
        let canon_scratch = canonicalize_tool_path(canon_cwd, scratch);
        if target.starts_with(&canon_scratch) {
            return true;
        }
    }

    // Never treat `$HOME/.octocode/agent` as a repository `.octocode/agent` scratch area.
    if let Some(home) = home_dir() {
        let canon_home = std::fs::canonicalize(&home).unwrap_or(home);
        if canon_cwd == canon_home {
            return false;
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
    let target = resolve_shell_or_tool_path(&canon_cwd, &raw_str);
    may_write_resolved(&target, &canon_cwd, allowed_scratch_roots)
}

fn check_shell_write_target(
    raw_target: &str,
    cwd: &Path,
    allowed_scratch_roots: &[PathBuf],
    allow_directory: bool,
) -> Option<String> {
    let trimmed = raw_target.trim_matches(|c| c == '"' || c == '\'');
    if trimmed.is_empty() || has_unresolved_shell_expansion(trimmed) {
        return Some(refusal(&format!(
            "Writing to `{raw_target}` (unresolved shell target)"
        )));
    }
    let canon_cwd = canonicalize_tool_path(cwd, Path::new("."));
    let resolved = resolve_shell_or_tool_path(&canon_cwd, trimmed);

    if !resolved.starts_with(&canon_cwd) {
        if !is_under_home(&resolved)
            && (is_throwaway_os_target(&resolved)
                || may_write_resolved(&resolved, &canon_cwd, allowed_scratch_roots))
        {
            return None;
        }
        if is_throwaway_os_target(&resolved) {
            return None;
        }
        if !may_write_resolved(&resolved, &canon_cwd, allowed_scratch_roots) {
            return Some(refusal(&format!("Changing {trimmed} from the shell")));
        }
        return None;
    }

    let ok = if allow_directory {
        may_write_resolved(&resolved, &canon_cwd, allowed_scratch_roots)
            || may_write_resolved(&resolved.join("notes.md"), &canon_cwd, allowed_scratch_roots)
    } else {
        may_write_resolved(&resolved, &canon_cwd, allowed_scratch_roots)
    };
    if ok {
        None
    } else {
        Some(refusal(&format!("Changing {trimmed} from the shell")))
    }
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

fn split_shell_segments(command: &str) -> Vec<String> {
    let mut segments = Vec::new();
    let mut cur = String::new();
    let mut chars = command.chars().peekable();
    let mut in_single = false;
    let mut in_double = false;

    while let Some(ch) = chars.next() {
        if in_single {
            if ch == '\'' {
                in_single = false;
            }
            cur.push(ch);
            continue;
        }
        if ch == '\\' {
            cur.push(ch);
            if let Some(next) = chars.next() {
                cur.push(next);
            }
            continue;
        }
        if in_double {
            if ch == '"' {
                in_double = false;
                cur.push(ch);
                continue;
            }
            if ch == '`' {
                segments.push(std::mem::take(&mut cur));
                continue;
            }
            if ch == '$' && chars.peek() == Some(&'(') {
                let _ = chars.next();
                segments.push(std::mem::take(&mut cur));
                continue;
            }
            cur.push(ch);
            continue;
        }

        match ch {
            '\'' => {
                in_single = true;
                cur.push(ch);
            }
            '"' => {
                in_double = true;
                cur.push(ch);
            }
            '#' if cur.trim().is_empty()
                || cur.ends_with(char::is_whitespace) =>
            {
                for next in chars.by_ref() {
                    if next == '\n' {
                        break;
                    }
                }
                segments.push(std::mem::take(&mut cur));
            }
            '\n' | '\r' | ';' | '(' | ')' | '`' => {
                segments.push(std::mem::take(&mut cur));
            }
            '$' if chars.peek() == Some(&'(') => {
                let _ = chars.next();
                segments.push(std::mem::take(&mut cur));
            }
            '|' => {
                if chars.peek() == Some(&'|') {
                    let _ = chars.next();
                }
                segments.push(std::mem::take(&mut cur));
            }
            '&' => {
                if chars.peek() == Some(&'>') {
                    // Keep `&>` / `&>>` inside current segment so redirect parser sees it.
                    cur.push(ch);
                    if let Some(gt) = chars.next() {
                        cur.push(gt);
                    }
                    if chars.peek() == Some(&'>')
                        && let Some(gt2) = chars.next()
                    {
                        cur.push(gt2);
                    }
                } else {
                    if chars.peek() == Some(&'&') {
                        let _ = chars.next();
                    }
                    segments.push(std::mem::take(&mut cur));
                }
            }
            _ => cur.push(ch),
        }
    }
    if !cur.trim().is_empty() {
        segments.push(cur);
    }
    segments
}

fn shell_words(segment: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut cur = String::new();
    let mut has_token = false;
    let mut chars = segment.chars().peekable();
    let mut in_single = false;
    let mut in_double = false;

    while let Some(ch) = chars.next() {
        if in_single {
            if ch == '\'' {
                in_single = false;
            } else {
                cur.push(ch);
            }
            continue;
        }
        if in_double {
            if ch == '"' {
                in_double = false;
            } else if ch == '\\' {
                if let Some(next) = chars.next() {
                    cur.push(next);
                }
            } else {
                cur.push(ch);
            }
            continue;
        }
        match ch {
            c if c.is_whitespace() => {
                if has_token {
                    words.push(std::mem::take(&mut cur));
                    has_token = false;
                }
            }
            '\'' => {
                in_single = true;
                has_token = true;
            }
            '"' => {
                in_double = true;
                has_token = true;
            }
            '\\' => {
                has_token = true;
                if let Some(next) = chars.next() {
                    cur.push(next);
                }
            }
            _ => {
                has_token = true;
                cur.push(ch);
            }
        }
    }
    if has_token {
        words.push(cur);
    }
    words
}

fn command_basename(token: &str) -> &str {
    let stripped = token.trim_start_matches('\\');
    stripped.rsplit('/').next().unwrap_or(stripped)
}

fn is_env_assignment(token: &str) -> bool {
    let Some((lhs, _)) = token.split_once('=') else {
        return false;
    };
    !lhs.is_empty()
        && lhs
            .chars()
            .enumerate()
            .all(|(i, c)| c == '_' || c.is_ascii_alphabetic() || (i > 0 && c.is_ascii_digit()))
}

/// Advance past leading `VAR=val` assignments and command wrappers (`command`, `builtin`,
/// `env`, `nice`, `nohup`, `time`, `timeout`, `stdbuf`, `xargs`), returning `None` when
/// the command is purely an introspection builtin like `command -v foo`.
fn unwrap_command_tokens(tokens: &[String]) -> Option<&[String]> {
    let mut idx = 0;
    while idx < tokens.len() {
        let tok = &tokens[idx];
        if is_env_assignment(tok) {
            idx += 1;
            continue;
        }
        let base = command_basename(tok);
        match base {
            "command" => {
                idx += 1;
                while idx < tokens.len() && tokens[idx].starts_with('-') {
                    if matches!(tokens[idx].as_str(), "-v" | "-V") {
                        return None;
                    }
                    if tokens[idx] == "--" {
                        idx += 1;
                        break;
                    }
                    idx += 1;
                }
            }
            "builtin" | "nohup" => {
                idx += 1;
                if idx < tokens.len() && tokens[idx] == "--" {
                    idx += 1;
                }
            }
            "time" => {
                idx += 1;
                while idx < tokens.len() && tokens[idx].starts_with('-') {
                    if tokens[idx] == "--" {
                        idx += 1;
                        break;
                    }
                    idx += 1;
                }
            }
            "env" => {
                idx += 1;
                while idx < tokens.len() {
                    let arg = &tokens[idx];
                    if arg == "--" {
                        idx += 1;
                        break;
                    }
                    if matches!(arg.as_str(), "-u" | "-C" | "-S" | "--unset" | "--chdir") {
                        idx += 2;
                        continue;
                    }
                    if arg.starts_with('-') || is_env_assignment(arg) {
                        idx += 1;
                        continue;
                    }
                    break;
                }
            }
            "nice" => {
                idx += 1;
                while idx < tokens.len() && tokens[idx].starts_with('-') {
                    if tokens[idx] == "-n" || tokens[idx] == "--adjustment" {
                        idx += 2;
                    } else if tokens[idx] == "--" {
                        idx += 1;
                        break;
                    } else {
                        idx += 1;
                    }
                }
            }
            "timeout" => {
                idx += 1;
                while idx < tokens.len() && tokens[idx].starts_with('-') {
                    if matches!(tokens[idx].as_str(), "-k" | "-s" | "--kill-after" | "--signal") {
                        idx += 2;
                    } else if tokens[idx] == "--" {
                        idx += 1;
                        break;
                    } else {
                        idx += 1;
                    }
                }
                if idx < tokens.len() {
                    idx += 1; // duration argument
                }
            }
            "stdbuf" => {
                idx += 1;
                while idx < tokens.len() && tokens[idx].starts_with('-') {
                    if matches!(tokens[idx].as_str(), "-i" | "-o" | "-e") {
                        idx += 2;
                    } else if tokens[idx] == "--" {
                        idx += 1;
                        break;
                    } else {
                        idx += 1;
                    }
                }
            }
            "xargs" => {
                idx += 1;
                while idx < tokens.len() && tokens[idx].starts_with('-') {
                    if matches!(
                        tokens[idx].as_str(),
                        "-I" | "-J" | "-L" | "-n" | "-P" | "-s" | "-d" | "-a" | "-E"
                    ) {
                        idx += 2;
                    } else if tokens[idx] == "--" {
                        idx += 1;
                        break;
                    } else {
                        idx += 1;
                    }
                }
            }
            _ => break,
        }
    }
    (idx < tokens.len()).then_some(&tokens[idx..])
}

fn strip_redirect_tokens(tokens: &[String]) -> (Vec<String>, Vec<String>) {
    let mut kept = Vec::with_capacity(tokens.len());
    let mut redir_targets = Vec::new();
    let mut i = 0;
    while i < tokens.len() {
        let tok = &tokens[i];
        // Exact operator token
        if matches!(tok.as_str(), ">" | ">>" | ">|" | "&>" | "&>>" | "<>")
            || (tok.ends_with(">>") && tok[..tok.len() - 2].chars().all(|c| c.is_ascii_digit()))
            || (tok.ends_with(">|") && tok[..tok.len() - 2].chars().all(|c| c.is_ascii_digit()))
            || (tok.ends_with('>') && tok[..tok.len() - 1].chars().all(|c| c.is_ascii_digit()))
        {
            if let Some(target) = tokens.get(i + 1)
                && !target.starts_with('&')
            {
                redir_targets.push(target.clone());
            }
            i += 2;
            continue;
        }
        // Inline operator + target (e.g. `>out.txt`, `&>out.txt`, `2>err.txt`, `>|out.txt`)
        if let Some(rest) = tok
            .strip_prefix("&>>")
            .or_else(|| tok.strip_prefix("&>"))
            .or_else(|| tok.strip_prefix(">|"))
            .or_else(|| tok.strip_prefix(">>"))
            .or_else(|| tok.strip_prefix("<>"))
            .or_else(|| tok.strip_prefix('>'))
        {
            if !rest.is_empty() && !rest.starts_with('&') {
                redir_targets.push(rest.to_owned());
            }
            i += 1;
            continue;
        }
        let digit_prefix_len = tok.chars().take_while(char::is_ascii_digit).count();
        if digit_prefix_len > 0 {
            let after_digits = &tok[digit_prefix_len..];
            if let Some(rest) = after_digits
                .strip_prefix(">>")
                .or_else(|| after_digits.strip_prefix(">|"))
                .or_else(|| after_digits.strip_prefix('>'))
            {
                if !rest.is_empty() && !rest.starts_with('&') {
                    redir_targets.push(rest.to_owned());
                } else if rest.is_empty()
                    && let Some(target) = tokens.get(i + 1)
                    && !target.starts_with('&')
                {
                    redir_targets.push(target.clone());
                    i += 2;
                    continue;
                }
                i += 1;
                continue;
            }
        }
        kept.push(tok.clone());
        i += 1;
    }
    (kept, redir_targets)
}

fn is_interpreter_name(base: &str) -> bool {
    matches!(
        base,
        "python"
            | "python2"
            | "python3"
            | "pypy"
            | "pypy3"
            | "node"
            | "nodejs"
            | "deno"
            | "bun"
            | "tsx"
            | "ts-node"
            | "ruby"
            | "irb"
            | "perl"
            | "php"
            | "lua"
            | "luajit"
            | "sh"
            | "bash"
            | "zsh"
            | "dash"
            | "fish"
            | "ksh"
            | "csh"
            | "tcsh"
            | "pwsh"
            | "powershell"
            | "osascript"
    ) || base
        .strip_prefix("python2.")
        .is_some_and(|rest| !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit()))
        || base
            .strip_prefix("python3.")
            .is_some_and(|rest| !rest.is_empty() && rest.chars().all(|c| c.is_ascii_digit()))
}

fn is_unconditional_writer(base: &str) -> bool {
    matches!(
        base,
        "rm" | "unlink"
            | "rmdir"
            | "mv"
            | "cp"
            | "chmod"
            | "chown"
            | "chgrp"
            | "truncate"
            | "dd"
            | "patch"
            | "install"
            | "ln"
            | "sponge"
            | "sqlite3"
            | "wget"
            | "ssh"
            | "scp"
            | "sftp"
            | "rsync"
            | "telnet"
            | "nc"
            | "ncat"
            | "socat"
            | "sudo"
            | "doas"
            | "su"
            | "eval"
            | "exec"
            | "octocode"
    )
}

fn check_git_tokens(args: &[String]) -> Option<String> {
    let mut i = 0;
    while i < args.len() {
        let arg = &args[i];
        if arg == "-c"
            || arg.starts_with("-c")
            || arg == "--git-dir"
            || arg.starts_with("--git-dir=")
            || arg == "--work-tree"
            || arg.starts_with("--work-tree=")
            || arg == "--config-env"
            || arg.starts_with("--config-env=")
            || arg == "--exec-path"
            || arg.starts_with("--exec-path=")
        {
            return Some(refusal("`git` with repository config/path overrides"));
        }
        if arg == "-C" || arg == "--namespace" {
            i += 2;
            continue;
        }
        if arg.starts_with("-C") {
            i += 1;
            continue;
        }
        if arg.starts_with('-') {
            i += 1;
            continue;
        }
        let sub = arg.as_str();
        let rest = &args[i + 1..];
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
            return None;
        }
        let list_only = match sub {
            "branch" | "tag" => {
                rest.is_empty()
                    || rest.iter().all(|a| {
                        matches!(
                            a.as_str(),
                            "-l" | "--list"
                                | "-a"
                                | "--all"
                                | "-r"
                                | "--remotes"
                                | "-v"
                                | "-vv"
                                | "--show-current"
                                | "--contains"
                                | "--merged"
                                | "--no-merged"
                        ) || a.starts_with("--format=")
                            || a.starts_with("--sort=")
                    }) && !rest.iter().any(|a| {
                        matches!(a.as_str(), "-d" | "-D" | "-m" | "-M" | "-c" | "-C" | "-f")
                    })
            }
            "remote" => {
                rest.is_empty()
                    || (rest.len() == 1 && matches!(rest[0].as_str(), "-v" | "--verbose"))
            }
            "stash" | "worktree" | "notes" => rest.first().is_some_and(|a| a == "list"),
            _ => false,
        };
        if list_only {
            return None;
        }
        return Some(refusal(&format!("`git {sub}`")));
    }
    None
}

fn check_gh_tokens(rest: &[String]) -> Option<String> {
    let plain: Vec<&str> = rest
        .iter()
        .map(String::as_str)
        .filter(|w| !w.starts_with('-'))
        .collect();
    if plain.first().copied() == Some("api") {
        let mut idx = 0;
        while idx < rest.len() {
            let w = rest[idx].as_str();
            if w == "-X" || w == "--method" {
                let verb = rest.get(idx + 1).map_or("", String::as_str);
                if !verb.eq_ignore_ascii_case("GET") {
                    return Some(refusal(&format!("`gh api -X {verb}`")));
                }
                idx += 2;
                continue;
            }
            if let Some(verb) = w
                .strip_prefix("--method=")
                .or_else(|| w.strip_prefix("-X"))
                .filter(|v| !v.is_empty())
            {
                if !verb.eq_ignore_ascii_case("GET") {
                    return Some(refusal(&format!("`gh api -X {verb}`")));
                }
                idx += 1;
                continue;
            }
            if matches!(
                w,
                "-f" | "-F" | "--field" | "--raw-field" | "--input"
            ) || w.starts_with("-f")
                || w.starts_with("-F")
                || w.starts_with("--field=")
                || w.starts_with("--raw-field=")
                || w.starts_with("--input=")
            {
                return Some(refusal("`gh api` with request fields"));
            }
            idx += 1;
        }
        return None;
    }
    if plain.first().copied() == Some("search") {
        return None;
    }
    let action = if plain.len() >= 2 {
        Some(plain[1])
    } else {
        plain.first().copied()
    };
    let is_read = matches!(
        action,
        None | Some(
            "view"
                | "list"
                | "status"
                | "diff"
                | "checks"
                | "search"
                | "ls"
                | "--help"
                | "help"
                | "version"
        )
    );
    if is_read {
        None
    } else {
        let label = plain.iter().take(2).copied().collect::<Vec<_>>().join(" ");
        Some(refusal(&format!("`gh {label}`")))
    }
}

fn check_awk_tokens(base: &str, args: &[String]) -> Option<String> {
    let mut script_seen = false;
    let mut i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        if arg == "-i"
            || arg == "--include"
            || arg == "-f"
            || arg == "--file"
            || arg.starts_with("-i")
            || arg == "inplace"
        {
            return Some(refusal(&format!("`{base}` with inplace/script flags")));
        }
        if matches!(arg, "-F" | "-v") {
            i += 2;
            continue;
        }
        if arg.starts_with('-') {
            i += 1;
            continue;
        }
        if !script_seen {
            script_seen = true;
            if arg.contains("system(")
                || arg.contains("system (")
                || arg.contains(">>")
                || arg.contains("| getline")
                || arg.contains("print >")
                || arg.contains("printf >")
                || (arg.contains('>') && !arg.contains(">=") && !arg.contains("->"))
                || (arg.contains('|') && !arg.contains("||"))
            {
                return Some(refusal(&format!(
                    "`{base}` script with command execution or output redirection"
                )));
            }
        }
        i += 1;
    }
    None
}

fn check_curl_tokens(
    args: &[String],
    cwd: &Path,
    allowed_scratch_roots: &[PathBuf],
) -> Option<String> {
    let mut i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        if matches!(
            arg,
            "-O" | "--remote-name"
                | "--remote-name-all"
                | "-J"
                | "--remote-header-name"
                | "-T"
                | "--upload-file"
                | "-D"
                | "--dump-header"
                | "-c"
                | "--cookie-jar"
        ) {
            return Some(refusal(&format!("`curl {arg}`")));
        }
        if arg == "-o" || arg == "--output" {
            let Some(target) = args.get(i + 1) else {
                return Some(refusal("`curl -o` without target"));
            };
            if let Some(err) = check_shell_write_target(target, cwd, allowed_scratch_roots, false) {
                return Some(err);
            }
            i += 2;
            continue;
        }
        if let Some(target) = arg
            .strip_prefix("--output=")
            .or_else(|| arg.strip_prefix("-o"))
            .filter(|v| !v.is_empty())
            && let Some(err) = check_shell_write_target(target, cwd, allowed_scratch_roots, false)
        {
            return Some(err);
        }
        i += 1;
    }
    None
}

fn check_operand_targets(
    cmd_name: &str,
    args: &[String],
    value_flags: &[&str],
    allow_directory: bool,
    require_operand: bool,
    cwd: &Path,
    allowed_scratch_roots: &[PathBuf],
) -> Option<String> {
    let mut operands = Vec::new();
    let mut after_double_dash = false;
    let mut i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        if !after_double_dash && arg == "--" {
            after_double_dash = true;
            i += 1;
            continue;
        }
        if !after_double_dash && value_flags.contains(&arg) {
            i += 2;
            continue;
        }
        if !after_double_dash && arg.starts_with('-') && arg != "-" {
            i += 1;
            continue;
        }
        operands.push(arg);
        i += 1;
    }
    if require_operand && operands.is_empty() {
        return Some(refusal(&format!("`{cmd_name}` without explicit path")));
    }
    for op in operands {
        if let Some(err) = check_shell_write_target(op, cwd, allowed_scratch_roots, allow_directory)
        {
            return Some(err);
        }
    }
    None
}

fn check_mktemp_tokens(
    args: &[String],
    cwd: &Path,
    allowed_scratch_roots: &[PathBuf],
) -> Option<String> {
    if args.iter().any(|a| a == "-u" || a == "--dry-run") {
        return None;
    }
    let mut explicit_targets = Vec::new();
    let mut use_tmpdir_flag = false;
    let mut i = 0;
    while i < args.len() {
        let arg = args[i].as_str();
        if arg == "-p" {
            if let Some(dir) = args.get(i + 1) {
                explicit_targets.push(dir.clone());
            } else {
                return Some(refusal("`mktemp -p` without directory"));
            }
            i += 2;
            continue;
        }
        if let Some(dir) = arg.strip_prefix("--tmpdir=") {
            explicit_targets.push(dir.to_owned());
            i += 1;
            continue;
        }
        if arg == "--tmpdir" || arg == "-t" {
            use_tmpdir_flag = true;
            i += 1;
            continue;
        }
        if arg == "--suffix" {
            i += 2;
            continue;
        }
        if arg.starts_with('-') {
            i += 1;
            continue;
        }
        explicit_targets.push(arg.to_owned());
        i += 1;
    }

    if explicit_targets.is_empty() {
        return None; // Defaults to OS `/tmp`, which is throwaway.
    }
    for target in explicit_targets {
        // With `-t` and a bare template name (no `/`), `mktemp -t foo.XXXX` writes inside `/tmp`.
        if use_tmpdir_flag && !target.contains('/') && !has_unresolved_shell_expansion(&target) {
            continue;
        }
        if let Some(err) = check_shell_write_target(&target, cwd, allowed_scratch_roots, false) {
            return Some(err);
        }
    }
    None
}

fn check_archive_tokens(base: &str, args: &[String]) -> Option<String> {
    match base {
        "tar" | "bsdtar" | "gtar" => {
            let has_exec = args.iter().any(|a| {
                a.starts_with("--to-command")
                    || a.starts_with("--use-compress-program")
                    || a.starts_with("--checkpoint-action")
                    || a.starts_with("--info-script")
                    || a == "-I"
                    || a == "-F"
            });
            if has_exec {
                return Some(refusal(&format!("`{base}` with command execution flags")));
            }
            let list_only = args.iter().any(|a| {
                a == "-t"
                    || a == "--list"
                    || a == "-tf"
                    || a == "-tvf"
                    || a == "tf"
                    || a == "tvf"
            }) && !args.iter().any(|a| {
                a == "-x"
                    || a == "--extract"
                    || a == "-c"
                    || a == "--create"
                    || a == "-r"
                    || a == "--append"
                    || a == "-u"
                    || a == "--update"
                    || a.starts_with("-x")
                    || a.starts_with("-c")
            });
            if list_only {
                None
            } else {
                Some(refusal(&format!("`{base}` archive extraction or creation")))
            }
        }
        "unzip" => {
            let list_or_pipe = args
                .iter()
                .any(|a| matches!(a.as_str(), "-l" | "-v" | "-t" | "-p" | "-Z"))
                && !args.iter().any(|a| a == "-d" || a.starts_with("-d"));
            if list_or_pipe {
                None
            } else {
                Some(refusal("`unzip` extraction"))
            }
        }
        "zip" => {
            let show_only = args
                .iter()
                .any(|a| matches!(a.as_str(), "-sf" | "--show-files"));
            if show_only {
                None
            } else {
                Some(refusal("`zip` archive modification"))
            }
        }
        _ => None,
    }
}

fn check_segment_tokens(
    segment: &str,
    cwd: &Path,
    allowed_scratch_roots: &[PathBuf],
) -> Option<String> {
    let raw_tokens = shell_words(segment);
    if raw_tokens.is_empty() {
        return None;
    }
    let (clean_tokens, redir_targets) = strip_redirect_tokens(&raw_tokens);
    for target in redir_targets {
        if let Some(err) = check_shell_write_target(&target, cwd, allowed_scratch_roots, false) {
            return Some(err);
        }
    }
    let unwrapped = unwrap_command_tokens(&clean_tokens)?;
    let head = &unwrapped[0];
    let base = command_basename(head);
    let args = &unwrapped[1..];

    if base == "." || base == "source" {
        return Some(refusal(&format!("`{base}` shell script execution")));
    }
    if is_interpreter_name(base) {
        return Some(refusal(&format!("`{base}` interpreter execution")));
    }
    if is_unconditional_writer(base) {
        return Some(refusal(&format!("`{base}`")));
    }

    match base {
        "sed" | "gsed" => {
            if args.iter().any(|a| {
                a == "--in-place"
                    || a.starts_with("--in-place=")
                    || (a.starts_with('-') && !a.starts_with("--") && a[1..].contains('i'))
            }) {
                return Some(refusal("In-place file editing (`-i`) from the shell"));
            }
        }
        "awk" | "gawk" | "mawk" | "nawk" => {
            if let Some(err) = check_awk_tokens(base, args) {
                return Some(err);
            }
        }
        "tee" => {
            if let Some(err) = check_operand_targets(
                "tee",
                args,
                &[],
                false,
                false,
                cwd,
                allowed_scratch_roots,
            ) {
                return Some(err);
            }
        }
        "touch" => {
            if let Some(err) = check_operand_targets(
                "touch",
                args,
                &["-t", "-d", "-r"],
                false,
                true,
                cwd,
                allowed_scratch_roots,
            ) {
                return Some(err);
            }
        }
        "mkdir" => {
            if let Some(err) = check_operand_targets(
                "mkdir",
                args,
                &["-m", "--mode"],
                true,
                true,
                cwd,
                allowed_scratch_roots,
            ) {
                return Some(err);
            }
        }
        "mktemp" => {
            if let Some(err) = check_mktemp_tokens(args, cwd, allowed_scratch_roots) {
                return Some(err);
            }
        }
        "tar" | "bsdtar" | "gtar" | "unzip" | "zip" => {
            if let Some(err) = check_archive_tokens(base, args) {
                return Some(err);
            }
        }
        "curl" => {
            if let Some(err) = check_curl_tokens(args, cwd, allowed_scratch_roots) {
                return Some(err);
            }
        }
        "git" => {
            if let Some(err) = check_git_tokens(args) {
                return Some(err);
            }
        }
        "gh" => {
            if let Some(err) = check_gh_tokens(args) {
                return Some(err);
            }
        }
        "man" => {
            if args.iter().any(|a| {
                matches!(a.as_str(), "-P" | "--pager" | "-H" | "--html")
                    || a.starts_with("-P")
                    || a.starts_with("--pager=")
            }) {
                return Some(refusal("`man` with custom pager/browser"));
            }
        }
        "base64" => {
            if args
                .iter()
                .any(|a| a == "-o" || a == "--output" || a.starts_with("-o") || a.starts_with("--output="))
            {
                return Some(refusal("`base64 -o`"));
            }
        }
        "ctags" | "etags" => {
            if args
                .iter()
                .any(|a| a == "-f" || a == "-o" || a.starts_with("-f") || a.starts_with("--output"))
            {
                return Some(refusal(&format!("`{base} -f`")));
            }
        }
        "npm" | "yarn" | "pnpm" | "cargo" | "pip" | "pip3" | "uv" | "gem" => {
            let sub = args
                .iter()
                .map(String::as_str)
                .find(|a| !a.starts_with('-'))
                .unwrap_or("");
            if matches!(
                sub,
                "install"
                    | "i"
                    | "add"
                    | "remove"
                    | "uninstall"
                    | "publish"
                    | "ci"
                    | "update"
                    | "up"
                    | "link"
                    | "init"
            ) {
                return Some(refusal(&format!("`{base} {sub}`")));
            }
        }
        _ => {}
    }

    None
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
            for segment in split_shell_segments(cmd) {
                if let Some(seg_refusal) =
                    check_segment_tokens(&segment, cwd, allowed_scratch_roots)
                {
                    return Some(seg_refusal);
                }
            }
            if let Some(git_refusal) = check_git_subcommands(cmd) {
                return Some(git_refusal);
            }
            if let Some(re) = REDIRECT_RE.as_ref() {
                for caps in re.captures_iter(cmd) {
                    let raw_target = caps
                        .get(1)
                        .map_or("", |m| m.as_str())
                        .trim_matches(|c| c == '"' || c == '\'');
                    if raw_target.is_empty() || raw_target.starts_with('&') {
                        continue;
                    }
                    if let Some(err) =
                        check_shell_write_target(raw_target, cwd, allowed_scratch_roots, false)
                    {
                        return Some(err);
                    }
                }
            }
            None
        }
        _ => None,
    }
}
