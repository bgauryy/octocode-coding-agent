//! Programs a read-only role must not run in these forms, though the shell parse reads them as readers: they write a
//! file through an option, run another program, or change remote state. The scan is over every word of the command, so
//! a false match refuses a read, which this role can afford. Ports `shell/role-exec.ts`.

use super::tables::TABLES;
use super::words::{base, words};
use crate::static_regex;
use regex::Regex;
use std::sync::LazyLock;

static GH_API_WRITES: LazyLock<Regex> = LazyLock::new(|| {
    static_regex(r"^(?:-X|--method|-f|-F|--field|--raw-field|--input)(?:=|$)|^-[XfF].")
});
static TAR_EXEC: LazyLock<Regex> = LazyLock::new(|| {
    static_regex(
        r"^(?:--to-command|--use-compress-program|--checkpoint-action|--info-script|--new-volume-script|--rsh-command|--rmt-command)(?:=|$)|^-[IF]",
    )
});
static MAN: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"^(?:-P|--pager|-H|--html)(?:=|$)|^-[PH]."));
static BASE64: LazyLock<Regex> = LazyLock::new(|| static_regex(r"^(?:-o|--output)(?:=|$)|^-o."));
static CTAGS: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"^(?:-[fo]|--output)(?:=|$)|^-[fo]."));
static SEGMENTS: LazyLock<Regex> = LazyLock::new(|| static_regex(r"&&|\|\||[;|&\n()`]|\$\("));
static GH_METHOD_INLINE: LazyLock<Regex> = LazyLock::new(|| static_regex(r"^(?:-X|--method=)"));

fn option(rest: &[String], pattern: &LazyLock<Regex>) -> bool {
    rest.iter().any(|w| pattern.is_match(w))
}

#[cfg(test)]
pub(crate) fn touch_static_regexes() {
    let _ = (
        &*GH_API_WRITES,
        &*TAR_EXEC,
        &*MAN,
        &*BASE64,
        &*CTAGS,
        &*SEGMENTS,
        &*GH_METHOD_INLINE,
    );
}

/// How a `gh api` call changes something: its method, or the fields that make it a POST.
fn gh_api_change(rest: &[String]) -> Option<String> {
    let method = rest.iter().position(|w| w == "-X" || w == "--method");
    let inline = rest
        .iter()
        .find(|w| GH_METHOD_INLINE.is_match(w) && w.len() > 2);
    let verb = match method {
        Some(at) => rest.get(at + 1).cloned(),
        None => inline.map(|w| GH_METHOD_INLINE.replace(w, "").into_owned()),
    }
    .map(|v| v.to_uppercase());
    match verb {
        Some(verb) => (verb != "GET").then(|| format!("gh api -X {verb}")),
        None => option(rest, &GH_API_WRITES).then(|| "gh api with fields (a POST)".to_owned()),
    }
}

fn gh_change(rest: &[String]) -> Option<String> {
    let plain: Vec<&String> = rest.iter().filter(|w| !w.starts_with('-')).collect();
    if plain.first().is_some_and(|w| w.as_str() == "api") {
        return gh_api_change(rest);
    }
    if plain.first().is_some_and(|w| w.as_str() == "search") {
        return None;
    }
    let action = if plain.len() >= 2 {
        Some(plain[1])
    } else {
        plain.first().copied()
    };
    match action {
        None => None,
        Some(a) if TABLES.gh_reads.contains(a.as_str()) => None,
        Some(_) => Some(format!(
            "gh {}",
            plain
                .iter()
                .take(2)
                .map(|s| s.as_str())
                .collect::<Vec<_>>()
                .join(" ")
        )),
    }
}

/// The first program form in `command` a read-only role refuses, described, or `None`.
pub(crate) fn role_exec_change(command: &str) -> Option<String> {
    for segment in SEGMENTS.split(command) {
        let tokens = words(segment, false);
        for at in 0..tokens.len() {
            let name = base(&tokens[at]);
            let rest = &tokens[at + 1..];
            if TABLES.remote_shells.contains(name) {
                return Some(format!(
                    "{name} (it runs commands on another host or through its options)"
                ));
            }
            if name == "gh"
                && let Some(change) = gh_change(rest)
            {
                return Some(format!("{change} (it changes GitHub or the checkout)"));
            }
            if name == "man" && option(rest, &MAN) {
                return Some("man with a pager or browser program".to_owned());
            }
            if name == "base64" && option(rest, &BASE64) {
                return Some("base64 -o (it writes a file)".to_owned());
            }
            if (name == "ctags" || name == "etags") && option(rest, &CTAGS) {
                return Some(format!("{name} -f (it writes a tags file)"));
            }
            if matches!(name, "tar" | "bsdtar" | "gtar") && option(rest, &TAR_EXEC) {
                return Some(format!("{name} running a program through its options"));
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remote_hosts_and_gh_writes_are_refused_and_reads_are_not() {
        assert!(role_exec_change("ssh host ls").is_some());
        assert!(role_exec_change("gh pr merge 3").is_some());
        assert!(role_exec_change("gh pr view 3").is_none());
        assert!(role_exec_change("gh api repos/x -X POST").is_some());
        assert!(role_exec_change("gh api repos/x").is_none());
        assert!(role_exec_change("man -P less ls").is_some());
        assert!(role_exec_change("ls").is_none());
    }
}
