//! Programs a read-only role must not run in these forms, though the shell parse reads them as readers: they write a
//! file through an option, run another program, or change remote state. The scan is over every word of the command, so
//! a false match refuses a read, which this role can afford. Ports `shell/role-exec.ts`.

use super::tables::TABLES;
use super::words::{base, words};
use regex::Regex;
use std::sync::LazyLock;

static GH_API_WRITES: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"^(?:-X|--method|-f|-F|--field|--raw-field|--input)(?:=|$)|^-[XfF].").ok()
});
static TAR_EXEC: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"^(?:--to-command|--use-compress-program|--checkpoint-action|--info-script|--new-volume-script|--rsh-command|--rmt-command)(?:=|$)|^-[IF]").ok()
});
static MAN: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"^(?:-P|--pager|-H|--html)(?:=|$)|^-[PH].").ok());
static BASE64: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"^(?:-o|--output)(?:=|$)|^-o.").ok());
static CTAGS: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"^(?:-[fo]|--output)(?:=|$)|^-[fo].").ok());
static SEGMENTS: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"&&|\|\||[;|&\n()`]|\$\(").ok());
static GH_METHOD_INLINE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"^(?:-X|--method=)").ok());

fn option(rest: &[String], pattern: &LazyLock<Option<Regex>>) -> bool {
    rest.iter()
        .any(|w| pattern.as_ref().is_some_and(|re| re.is_match(w)))
}

fn gh_change(rest: &[String]) -> Option<String> {
    let plain: Vec<&String> = rest.iter().filter(|w| !w.starts_with('-')).collect();
    if plain.first().is_some_and(|w| w.as_str() == "api") {
        let method = rest.iter().position(|w| w == "-X" || w == "--method");
        let inline = rest
            .iter()
            .find(|w| GH_METHOD_INLINE.as_ref().is_some_and(|re| re.is_match(w)) && w.len() > 2);
        let verb = match method {
            Some(at) => rest.get(at + 1).cloned(),
            None => inline.map(|w| {
                GH_METHOD_INLINE
                    .as_ref()
                    .map_or_else(|| w.clone(), |re| re.replace(w, "").into_owned())
            }),
        }
        .map(|v| v.to_uppercase());
        if let Some(verb) = &verb
            && verb != "GET"
        {
            return Some(format!("gh api -X {verb}"));
        }
        if verb.is_none() && option(rest, &GH_API_WRITES) {
            return Some("gh api with fields (a POST)".to_owned());
        }
        return None;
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
    let segments: Vec<&str> = match SEGMENTS.as_ref() {
        Some(re) => re.split(command).collect(),
        None => vec![command],
    };
    for segment in segments {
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
