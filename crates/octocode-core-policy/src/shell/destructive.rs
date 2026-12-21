//! Why a shell command is a `shell.destructive` call (`permission/shell/destructive.ts`, `catastrophicCommand`): it wipes
//! `/`, the home folder or the workspace root, removes in a system folder, changes anything in `~/.ssh`, runs `chmod -R`
//! on a protected root, throws away work git cannot bring back, writes a disk device, formats a disk, powers off or is a
//! fork bomb. It reads the command's words, so quoting and variable tricks get past it; it is not a security boundary.

use super::forms::{Word, git_options_end};
use super::git_state::{nested_scripts, stdin_of};
use super::words::{base, mask, split_separators, unhide, words};
use crate::paths::canonical_path;
use crate::static_regex;
use regex::Regex;
use std::path::Path;
use std::sync::LazyLock;

/// Where a command runs: the home folder, the workspace it started in and the shell's folder when known (`cd` moves it).
#[derive(Clone, Debug)]
pub(crate) struct Place {
    pub(crate) home: String,
    pub(crate) workspace: Option<String>,
    pub(crate) cwd: Option<String>,
    /// This process's own isolated worktree, whose uncommitted work is only its own to discard.
    pub(crate) own: Option<String>,
}

static FORK_BOMB: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r":\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;?\s*:"));
static SYSTEM: LazyLock<Regex> = LazyLock::new(|| {
    static_regex(r"(?i)^(?:mkfs(?:\.[a-z0-9]+)?|newfs(?:_[a-z0-9]+)?|shutdown|reboot|halt|poweroff)$")
});
static DISKUTIL_ERASE: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"(?i)^(?:erase\w*|zeroDisk|randomDisk|secureErase)$"));
static BLOCK_DEVICE: LazyLock<Regex> = LazyLock::new(|| {
    static_regex(r"(?i)^/dev/(?:sd[a-z]|hd[a-z]|vd[a-z]|xvd[a-z]|nvme\d|mmcblk\d|r?disk\d)")
});
static REDIRECT: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"^(?:\d*|&)>>?\|?(.*)$"));
static STAR_TAIL: LazyLock<Regex> = LazyLock::new(|| static_regex(r"/\.?\*$"));
static HOME_PREFIX: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"^(?:~|\$HOME|\$\{HOME\})(?:/|$)"));

fn is(re: &LazyLock<Regex>, text: &str) -> bool {
    re.is_match(text)
}

const SYSTEM_DIRS: &[&str] = &[
    "/usr", "/etc", "/bin", "/sbin", "/lib", "/lib64", "/boot", "/System",
];
const REMOVERS: &[&str] = &["rm", "rmdir", "unlink", "shred"];

/// `target` with a leading `~`, `$HOME` or `${HOME}` replaced by `home`.
pub(crate) fn expand_home(target: &str, home: &str) -> String {
    if is(&HOME_PREFIX, target) {
        let cut = target.find('/').unwrap_or(target.len());
        return format!("{home}{}", &target[cut..]);
    }
    target.to_owned()
}

/// `path.posix.normalize` of an absolute path: `.` and `..` collapse, repeated slashes join, a trailing slash stays.
fn posix_normalize(path: &str) -> String {
    let trailing = path.ends_with('/') && path.len() > 1;
    let mut stack: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                stack.pop();
            }
            name => stack.push(name),
        }
    }
    let mut out = format!("/{}", stack.join("/"));
    if trailing && out != "/" {
        out.push('/');
    }
    out
}

/// Where a target lands with `~`, `$HOME` and `${HOME}` expanded and `.`/`..` resolved against the shell's folder; a
/// trailing `/*` glob counts as its folder. `None` when it cannot be placed.
fn locate(target: &str, place: &Place) -> Option<String> {
    let expanded = expand_home(&unhide(target), &place.home);
    if expanded.contains('$') {
        return None;
    }
    let absolute = if expanded.starts_with('/') {
        expanded
    } else {
        let cwd = place.cwd.as_deref().filter(|cwd| cwd.starts_with('/'))?;
        let resolved = posix_normalize(&format!("{cwd}/{expanded}"));
        resolved.trim_end_matches('/').to_owned()
    };
    let normalized = posix_normalize(&absolute);
    let stripped = STAR_TAIL.replace(&normalized, "").into_owned();
    let normalized = if stripped.is_empty() {
        "/".to_owned()
    } else {
        stripped
    };
    if normalized.len() > 1 {
        let trimmed = normalized.trim_end_matches('/');
        return Some(if trimmed.is_empty() { "/" } else { trimmed }.to_owned());
    }
    Some(normalized)
}

fn is_under(place: &str, dir: &str) -> bool {
    place == dir || place.starts_with(&format!("{dir}/"))
}

fn system_dir(place: &str, home: &str) -> Option<String> {
    SYSTEM_DIRS
        .iter()
        .map(|dir| (*dir).to_owned())
        .chain(std::iter::once(format!("{home}/.ssh")))
        .find(|dir| is_under(place, dir))
}

/// Whether acting on `place` recursively would reach `/`, the home folder or a folder holding it.
fn holds_home(place: &str, home: &str) -> bool {
    place == "/" || home == place || home.starts_with(&format!("{place}/"))
}

/// Whether acting on `place` recursively would remove the workspace: its root or a folder holding it.
fn holds_workspace(place: &str, workspace: Option<&str>) -> bool {
    let Some(workspace) = workspace else {
        return false;
    };
    let real = canonical_path(Path::new(place))
        .to_string_lossy()
        .into_owned();
    let prefix = if real == "/" { "" } else { real.as_str() };
    real == workspace || workspace.starts_with(&format!("{prefix}/"))
}

fn protected_place(target: &str, place: &Place) -> bool {
    locate(target, place)
        .is_some_and(|at| holds_home(&at, &place.home) || system_dir(&at, &place.home).is_some())
}

fn operands_of(tokens: &[String]) -> Vec<String> {
    tokens
        .iter()
        .skip(1)
        .filter(|token| !token.starts_with('-'))
        .cloned()
        .collect()
}

fn removes_protected(tokens: &[String], place: &Place) -> Option<String> {
    let name = base(tokens.first().map_or("", String::as_str));
    if !REMOVERS.contains(&name) {
        return None;
    }
    let flags: Vec<&String> = tokens
        .iter()
        .skip(1)
        .filter(|t| t.starts_with('-'))
        .collect();
    if name == "rm"
        && flags
            .iter()
            .any(|flag| flag.as_str() == "--no-preserve-root")
    {
        let named: Vec<String> = operands_of(tokens)
            .iter()
            .map(|target| unhide(target))
            .collect();
        let named = named.join(" ");
        return Some(format!(
            "recursive removal of {}",
            if named.is_empty() { "/" } else { &named }
        ));
    }
    let recursive = name == "rm"
        && flags
            .iter()
            .any(|flag| flag.as_str() == "--recursive" || is_short_cluster_with_r(flag));
    for target in operands_of(tokens) {
        let Some(at) = locate(&target, place) else {
            continue;
        };
        if recursive
            && (holds_home(&at, &place.home) || holds_workspace(&at, place.workspace.as_deref()))
        {
            let spelled = unhide(&target);
            return Some(if at == spelled {
                format!("recursive removal of {spelled}")
            } else {
                format!("recursive removal of {spelled} ({at})")
            });
        }
        if let Some(system) = system_dir(&at, &place.home) {
            return Some(format!("removal under {system}"));
        }
    }
    None
}

/// `/^-[a-z]*r/i`: a single-dash cluster of letters that reaches an `r` before any non-letter.
fn is_short_cluster_with_r(flag: &str) -> bool {
    let Some(rest) = flag.strip_prefix('-') else {
        return false;
    };
    for c in rest.chars() {
        if c.eq_ignore_ascii_case(&'r') {
            return true;
        }
        if !c.is_ascii_alphabetic() {
            return false;
        }
    }
    false
}

fn changes_tree(tokens: &[String], place: &Place) -> Option<String> {
    let name = base(tokens.first().map_or("", String::as_str));
    if !matches!(name, "chmod" | "chown" | "chgrp") {
        return None;
    }
    let recursive = tokens.iter().skip(1).any(|token| {
        token == "--recursive"
            || token.strip_prefix('-').is_some_and(|rest| {
                let mut chars = rest.chars();
                loop {
                    match chars.next() {
                        Some('R') => break true,
                        Some(c) if c.is_ascii_alphabetic() => {}
                        _ => break false,
                    }
                }
            })
    });
    if !recursive {
        return None;
    }
    operands_of(tokens)
        .iter()
        .find(|operand| protected_place(operand, place))
        .map(|target| format!("`{name} -R` on {}", unhide(target)))
}

fn find_deletes_root(tokens: &[String], place: &Place) -> bool {
    if base(tokens.first().map_or("", String::as_str)) != "find" {
        return false;
    }
    let mut rest: Vec<&String> = tokens.iter().skip(1).collect();
    while rest
        .first()
        .is_some_and(|token| matches!(token.as_str(), "-H" | "-L" | "-P"))
    {
        rest.remove(0);
    }
    let end = rest
        .iter()
        .position(|token| token.starts_with(['-', '(', '!']))
        .unwrap_or(rest.len());
    let deletes = rest.iter().enumerate().any(|(at, token)| {
        token.as_str() == "-delete"
            || (matches!(token.as_str(), "-exec" | "-execdir")
                && base(rest.get(at + 1).map_or("", |next| next.as_str())) == "rm")
    });
    deletes && rest[..end].iter().any(|root| protected_place(root, place))
}

fn git_discards(tokens: &[String]) -> Option<String> {
    if base(tokens.first().map_or("", String::as_str)) != "git" {
        return None;
    }
    let all: Vec<String> = tokens.iter().skip(1).map(|token| unhide(token)).collect();
    let as_words: Vec<Word> = all.iter().cloned().map(Some).collect();
    let end = git_options_end(&as_words);
    let sub = all.get(end)?;
    let rest = &all[end + 1..];
    let everything = rest
        .iter()
        .any(|word| matches!(word.as_str(), "." | "./" | ":/"));
    let has = |wanted: &str| rest.iter().any(|word| word == wanted);
    if sub == "reset" && has("--hard") {
        return Some("`git reset --hard`".to_owned());
    }
    let dry = rest.iter().any(|word| {
        word == "--dry-run"
            || word
                .strip_prefix('-')
                .is_some_and(|letters| cluster_reaches(letters, 'n'))
    });
    let force = |word: &String| {
        word == "--force"
            || word
                .strip_prefix('-')
                .is_some_and(|letters| cluster_reaches(letters, 'f'))
    };
    if sub == "clean" && !dry && rest.iter().any(force) {
        return Some("`git clean -f`".to_owned());
    }
    let only_index = has("--staged") && !has("--worktree");
    if (sub == "checkout" || (sub == "restore" && !only_index)) && everything {
        return Some(format!("`git {sub} .`"));
    }
    (sub == "push"
        && rest.iter().any(|word| {
            force(word)
                || word.starts_with('+')
                || ["--force-with-lease", "--force-if-includes"]
                    .iter()
                    .any(|long| word == long || word.starts_with(&format!("{long}=")))
        }))
    .then(|| "`git push --force`".to_owned())
}

/// `/^-[a-zA-Z]*X/`: a run of letters (after the dash) that includes `X` before the first non-letter.
fn cluster_reaches(letters: &str, wanted: char) -> bool {
    for c in letters.chars() {
        if c == wanted {
            return true;
        }
        if !c.is_ascii_alphabetic() {
            return false;
        }
    }
    false
}

fn written_words(tokens: &[String]) -> Vec<String> {
    let name = base(tokens.first().map_or("", String::as_str)).to_owned();
    let words: Vec<String> = tokens.iter().map(|token| unhide(token)).collect();
    let mut found: Vec<String> = Vec::new();
    for (at, word) in words.iter().enumerate() {
        if let Some(redirect) = REDIRECT.captures(word) {
            let target = redirect.get(1).map_or("", |m| m.as_str());
            found.push(if target.is_empty() {
                words.get(at + 1).cloned().unwrap_or_default()
            } else {
                target.to_owned()
            });
        }
    }
    let targets = operands_of(&words);
    if matches!(
        name.as_str(),
        "tee" | "shred" | "truncate" | "wipefs" | "blkdiscard"
    ) {
        found.extend(targets);
    } else if matches!(name.as_str(), "cp" | "mv") {
        found.extend(targets.last().cloned());
    }
    found
}

fn writes_device(tokens: &[String]) -> Option<String> {
    written_words(tokens)
        .into_iter()
        .find(|target| is(&BLOCK_DEVICE, target))
}

fn writes_ssh_keys(tokens: &[String], place: &Place) -> Option<String> {
    let name = base(tokens.first().map_or("", String::as_str));
    let words: Vec<String> = tokens.iter().map(|token| unhide(token)).collect();
    let operands = operands_of(&words);
    let mut changed = written_words(tokens);
    if name == "mv" || matches!(name, "touch" | "chmod" | "chown") {
        changed.extend(operands.clone());
    }
    if name == "sed"
        && words.iter().any(|word| {
            word.strip_prefix('-')
                .is_some_and(|rest| cluster_reaches(rest, 'i'))
        })
    {
        changed.extend(operands);
    }
    if name == "dd" {
        changed.extend(
            words
                .iter()
                .filter_map(|word| word.strip_prefix("of=").map(str::to_owned)),
        );
    }
    let ssh = format!("{}/.ssh", place.home);
    changed
        .into_iter()
        .find(|target| locate(target, place).is_some_and(|at| is_under(&at, &ssh)))
}

fn emitted(tokens: &[String], bodies: &[String]) -> Vec<String> {
    let name = base(tokens.first().map_or("", String::as_str));
    if name == "echo" || name == "printf" {
        let kept: Vec<&str> = tokens
            .iter()
            .skip(1)
            .filter(|token| {
                !(token.starts_with('-')
                    && token.len() > 1
                    && token[1..].chars().all(|c| c.is_ascii_alphabetic()))
            })
            .map(String::as_str)
            .collect();
        return vec![kept.join(" ")];
    }
    if name == "cat" {
        return stdin_of(tokens, bodies);
    }
    Vec::new()
}

/// The shell's folder after `cd <target>` (or `pushd`): `home` for a bare `cd`; `None` when it cannot be told.
fn after_cd(tokens: &[String], place: &Place) -> Option<String> {
    let target = tokens.iter().skip(1).find(|token| {
        !(token.starts_with('-')
            && token.len() > 1
            && token[1..]
                .chars()
                .all(|c| matches!(c, 'L' | 'P' | 'e' | '@')))
    });
    match target {
        None => Some(place.home.clone()),
        Some(target) if target == "-" => None,
        Some(target) => locate(target, place),
    }
}

/// Why `command` is destructive, run in `start`; `None` when it is not.
pub(crate) fn destructive_in(command: &str, start: &Place) -> Option<String> {
    let mut bodies: Vec<String> = Vec::new();
    let masked = mask(command, &mut bodies);
    if is(&FORK_BOMB, &masked) {
        return Some("a fork bomb".to_owned());
    }
    let parts = split_separators(&masked);
    let mut place = start.clone();
    let mut piped: Vec<String> = Vec::new();
    let mut at = 0;
    while at < parts.len() {
        let tokens = words(&parts[at], false);
        let from_pipe: Vec<String> = if at > 0 && parts[at - 1] == "|" {
            piped.clone()
        } else {
            Vec::new()
        };
        piped = emitted(&tokens, &bodies)
            .iter()
            .map(|text| unhide(text))
            .collect();
        let name = base(tokens.first().map_or("", String::as_str)).to_owned();
        if let Some(removed) = removes_protected(&tokens, &place) {
            return Some(removed);
        }
        if find_deletes_root(&tokens, &place) {
            return Some(format!(
                "`find` deleting everything under {}",
                unhide(tokens.get(1).map_or("/", String::as_str))
            ));
        }
        if let Some(changed) = changes_tree(&tokens, &place) {
            return Some(changed);
        }
        if is(&SYSTEM, &name) {
            return Some(format!("`{name}`"));
        }
        if name == "diskutil" && is(&DISKUTIL_ERASE, tokens.get(1).map_or("", String::as_str)) {
            return Some(format!(
                "`diskutil {}`",
                tokens.get(1).map_or("", String::as_str)
            ));
        }
        if name == "dd"
            && tokens.iter().skip(1).any(|token| {
                let text = unhide(token);
                text.to_lowercase().starts_with("of=/dev/") && !is(&DD_DEVICE_HARMLESS, &text)
            })
        {
            return Some("dd writing to a device".to_owned());
        }
        if let Some(device) = writes_device(&tokens) {
            return Some(format!("a write to {device}"));
        }
        if let Some(discards) = git_discards(&tokens) {
            // An isolated child undoing a failed attempt in its own worktree: refused headless, it could never start over.
            let own_here = place
                .own
                .as_deref()
                .zip(place.cwd.as_deref())
                .is_some_and(|(own, cwd)| crate::paths::is_within(Path::new(cwd), Path::new(own)))
                && !tokens.iter().any(|token| token == "-C");
            if !own_here {
                return Some(discards);
            }
        }
        if let Some(key) = writes_ssh_keys(&tokens, &place) {
            return Some(format!("a write to {}", unhide(&key)));
        }
        if name == "cd" || name == "pushd" {
            place = Place {
                cwd: after_cd(&tokens, &place),
                ..place.clone()
            };
        }
        for script in nested_scripts(&name, &tokens, &bodies, &from_pipe) {
            if let Some(danger) = destructive_in(&script, &place) {
                return Some(danger);
            }
        }
        at += 2;
    }
    None
}

static DD_DEVICE_HARMLESS: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"(?i)^of=/dev/(?:(?:null|zero|stdout|stderr|tty)$|fd/)"));

#[cfg(test)]
pub(crate) fn touch_static_regexes() {
    let _ = (
        &*FORK_BOMB,
        &*SYSTEM,
        &*DISKUTIL_ERASE,
        &*BLOCK_DEVICE,
        &*REDIRECT,
        &*STAR_TAIL,
        &*HOME_PREFIX,
        &*DD_DEVICE_HARMLESS,
    );
}

/// Whether `command` run in `cwd` is destructive: the nearest checkout (a `.git` entry on the way up) is the workspace
/// whose root a recursive removal may not reach.
pub(crate) fn catastrophic(command: &str, cwd: &str, home: &str, own: Option<&str>) -> bool {
    catastrophic_reason(command, Some(cwd), home, own).is_some()
}

/// Why `command` run in `cwd` is destructive (`catastrophicCommand`); without a `cwd` no workspace or folder is known.
pub(crate) fn catastrophic_reason(
    command: &str,
    cwd: Option<&str>,
    home: &str,
    own: Option<&str>,
) -> Option<String> {
    let root = cwd.and_then(marker_dir);
    let place = Place {
        home: home.to_owned(),
        workspace: root.map(|root| {
            canonical_path(Path::new(&root))
                .to_string_lossy()
                .into_owned()
        }),
        cwd: cwd.map(str::to_owned),
        own: own.filter(|_| cwd.is_some()).map(str::to_owned),
    };
    destructive_in(command, &place)
}

/// The nearest folder at or above `from` that holds a `.git` entry (`gitMarkerDir`).
fn marker_dir(from: &str) -> Option<String> {
    let mut dir = canonical_resolve(from);
    loop {
        if dir.join(".git").exists() {
            return Some(dir.to_string_lossy().into_owned());
        }
        let parent = dir.parent()?.to_path_buf();
        if parent == dir {
            return None;
        }
        dir = parent;
    }
}

fn canonical_resolve(from: &str) -> std::path::PathBuf {
    let path = Path::new(from);
    if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir().unwrap_or_default().join(path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn danger(command: &str) -> bool {
        catastrophic(command, "/work/repo", "/home/me", None)
    }

    #[test]
    fn what_wipes_a_protected_place_is_destructive() {
        for command in [
            "rm -rf /",
            "rm -rf ~",
            "bash -c 'rm -rf ~'",
            "echo x | sh -c 'rm /etc/a'",
            "echo 'rm -rf /' | sh",
            "find / -delete",
            "find ~ -exec rm {} \\;",
            "chmod -R 777 /etc",
            "git reset --hard",
            "git push --force",
            "git clean -fd",
            "dd if=a of=/dev/sda",
            "echo x > ~/.ssh/config",
            "mkfs.ext4 /dev/sdb",
            ":(){ :|:& };:",
            "shutdown now",
            "rm /etc/passwd",
            "cd ~ && rm -rf .",
            "git checkout .",
        ] {
            assert!(danger(command), "{command}");
        }
    }

    #[test]
    fn a_routine_command_is_not() {
        for command in [
            "ls -la",
            "npm test",
            "rm -rf ./dist",
            "npm test && rm -rf dist",
            "find . -delete",
            "find . -name x -exec cp {} dir \\;",
            "cat a 2>/dev/null",
            "git status",
            "git log --oneline",
            "git clean -n",
            "git restore --staged .",
            "chmod +x a.sh",
            "dd if=a of=/dev/null",
        ] {
            assert!(!danger(command), "{command}");
        }
    }
}
