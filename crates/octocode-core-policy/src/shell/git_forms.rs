//! How a git call is judged beyond the list of commands that change the tree: whether it is a read a read-only role may
//! run. The list is closed on purpose: a subcommand nobody wrote down is not a read. Ports `shell/git-forms.ts`
//! (`gitRoleGlobal`, `gitUnread`); `git_ref_move` (`gitRefMove`) serves the isolated-tree guard.

use super::forms::{Word, git_options_end};
use super::readers::computed_option;
use super::tables::TABLES;
use crate::static_regex;
use regex::Regex;
use std::sync::LazyLock;

static PRINT_SETTING: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"(?i)^(?:core\.quotepath|color\.[A-Za-z0-9_.-]+)="));
static CONFIG_READS: LazyLock<Regex> = LazyLock::new(|| {
    static_regex(r"^(?:--get|--get-all|--get-regexp|--get-urlmatch|--list|-l)$")
});
static CONFIG_WRITES: LazyLock<Regex> = LazyLock::new(|| {
    static_regex(r"^(?:--add|--replace-all|--unset|--unset-all|--rename-section|--remove-section|--edit|-e)$")
});
static BRANCH_SHORT: LazyLock<Regex> = LazyLock::new(|| static_regex(r"^-[arvl]+$"));
static TAG_SHORT: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"^-(?:[il]+|n[0-9]*)$"));

fn is(re: &LazyLock<Regex>, text: &str) -> bool {
    re.is_match(text)
}

/// The first global option of `rest` (git's words) a read-only role may not use, as written.
pub(crate) fn git_role_global(rest: &[Word]) -> Option<String> {
    let end = git_options_end(rest).min(rest.len());
    let mut at = 0;
    while at < end {
        let word = &rest[at];
        let next = rest.get(at + 1).and_then(|w| w.as_deref());
        // `-C $X` may expand to more words, as a computed option may; a `-c` setting that only changes how a read prints.
        if (word.as_deref() == Some("-C") && rest.get(at + 1).is_some_and(Option::is_some))
            || (word.as_deref() == Some("-c") && is(&PRINT_SETTING, next.unwrap_or("")))
        {
            at += 1;
        } else if word.is_none()
            || word.as_deref() == Some("-C")
            || !word
                .as_deref()
                .is_some_and(|w| TABLES.role_git_globals.contains(w))
        {
            return Some(
                word.clone()
                    .unwrap_or_else(|| "a computed option".to_owned()),
            );
        }
        at += 1;
    }
    None
}

/// The list-form options of `branch` and `tag`: whether each makes the next operands patterns, and whether its value may
/// be the next word.
fn listing(name: &str) -> Option<(bool, bool)> {
    match name {
        "--all" | "--remotes" | "--verbose" | "--show-current" | "--color" | "--no-color"
        | "--column" | "--no-column" | "--abbrev" | "--no-abbrev" | "--ignore-case"
        | "--omit-empty" => Some((false, false)),
        "--list" => Some((true, false)),
        "--contains" | "--no-contains" | "--merged" | "--no-merged" | "--points-at" | "--sort"
        | "--format" => Some((true, true)),
        _ => None,
    }
}

/// Whether `git branch` or `git tag` with `words` only lists.
fn only_lists(words: &[Word], short: &LazyLock<Regex>) -> bool {
    let mut patterns = false;
    let mut at = 0;
    while at < words.len() {
        let Some(word) = &words[at] else {
            return false;
        };
        if !word.starts_with('-') {
            if !patterns {
                return false;
            }
            at += 1;
            continue;
        }
        if is(short, word) {
            if word.contains('l') {
                patterns = true;
            }
            at += 1;
            continue;
        }
        let (name, value) = match word.split_once('=') {
            Some((name, value)) => (name, Some(value)),
            None => (word.as_str(), None),
        };
        let Some((operands, valued)) = listing(name) else {
            return false;
        };
        if operands {
            patterns = true;
        }
        if valued && value.is_none() {
            at += 1;
        }
        at += 1;
    }
    true
}

fn list_form(sub: &str, words: &[Word], after: &[Word]) -> bool {
    let verb = after.first().and_then(|v| v.as_deref());
    match sub {
        "branch" => only_lists(words, &BRANCH_SHORT),
        "tag" => only_lists(words, &TAG_SHORT),
        "remote" => match verb {
            None => words
                .iter()
                .all(|w| matches!(w.as_deref(), Some("-v" | "--verbose"))),
            Some(v) => {
                v == "get-url"
                    || (v == "show"
                        && (after.len() == 1 || words.iter().any(|w| w.as_deref() == Some("-n"))))
            }
        },
        "stash" => matches!(verb, Some("list" | "show")),
        "worktree" => verb == Some("list"),
        "notes" => matches!(verb, None | Some("list" | "show")),
        "reflog" => matches!(verb, None | Some("show")),
        "config" => {
            words
                .iter()
                .any(|w| w.as_deref().is_some_and(|w| is(&CONFIG_READS, w)))
                && !words
                    .iter()
                    .any(|w| w.as_deref().is_some_and(|w| is(&CONFIG_WRITES, w)))
        }
        "format-patch" => words.iter().any(|w| w.as_deref() == Some("--stdout")),
        _ => false,
    }
}

/// Why this git call is not a read: `rest` are git's words (their source text in `raws`), `sub` and `after` its
/// subcommand and operands.
pub(crate) fn git_unread(
    rest: &[Word],
    raws: &[String],
    sub: &Word,
    after: &[Word],
) -> Option<String> {
    let end = git_options_end(rest);
    let Some(sub) = sub else {
        return (end < rest.len()).then(|| "git with a computed subcommand".to_owned());
    };
    let words: Vec<Word> = rest.iter().skip(end + 1).cloned().collect();
    if TABLES.git_readers.contains(sub.as_str()) {
        let mut args: Vec<Word> = vec![Some(sub.clone())];
        args.extend(words);
        let raw_tail = raws.get(end..).unwrap_or(&[]);
        return computed_option("git", &args, Some(raw_tail))
            .map(|_| format!("git {sub} with a word that may expand to an option"));
    }
    if list_form(sub, &words, after) {
        None
    } else {
        Some(format!("git {sub}"))
    }
}

static MOVES_BRANCH: LazyLock<Regex> = LazyLock::new(|| {
    static_regex(r"^(?:-[a-zA-Z]*[dDmMcCf]|--delete|--move|--copy|--force)(?:=|$)")
});
static MOVES_TAG: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"^(?:-[a-zA-Z]*[df]|--delete|--force)(?:=|$)"));
static MOVES_CHECKOUT: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"^(?:-B|-C|--force-create)(?:=|$)"));
static DELETES_SYMBOLIC: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"^(?:-d|--delete)$"));
static WRITES_LOCAL_REF: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"^\+?[^:]*:.+$"));
static LOCAL_PUSH_TARGET: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"^(?:\.{1,2}|/.*|\.{1,2}/.*|~.*)$"));

#[cfg(test)]
pub(crate) fn touch_static_regexes() {
    let _ = (
        &*PRINT_SETTING,
        &*CONFIG_READS,
        &*CONFIG_WRITES,
        &*BRANCH_SHORT,
        &*TAG_SHORT,
        &*MOVES_BRANCH,
        &*MOVES_TAG,
        &*MOVES_CHECKOUT,
        &*DELETES_SYMBOLIC,
        &*WRITES_LOCAL_REF,
        &*LOCAL_PUSH_TARGET,
    );
}

/// The ref-moving command this git call is, for an isolated child, whose worktree shares every branch, tag and stash
/// with the main checkout: changing one there changes it for the parent as well, with no file to name. Creating a new
/// branch or tag is not one; nor is moving this worktree's own detached `HEAD`.
pub(crate) fn git_ref_move(rest: &[Word], sub: &Word, after: &[Word]) -> Option<String> {
    let sub = sub.as_deref()?;
    let end = git_options_end(rest).min(rest.len());
    let words: Vec<&Word> = rest.iter().skip(end + 1).collect();
    let cut = words
        .iter()
        .position(|w| w.as_deref() == Some("--"))
        .unwrap_or(words.len());
    let options: Vec<&str> = words[..cut]
        .iter()
        .filter_map(|w| w.as_deref())
        .filter(|w| w.starts_with('-'))
        .collect();
    let first = after.first().and_then(|w| w.as_deref());
    if TABLES.git_ref_plumbing.contains(sub) {
        // `symbolic-ref HEAD` only prints.
        if sub == "symbolic-ref"
            && after.len() < 2
            && !options.iter().any(|w| is(&DELETES_SYMBOLIC, w))
        {
            return None;
        }
        return Some(format!("git {sub}"));
    }
    if sub == "reflog" {
        return matches!(first, Some("expire" | "delete"))
            .then(|| format!("git reflog {}", first.unwrap_or_default()));
    }
    // `refs/stash` is shared, so a plain stash moves the child's work out of the worktree its saved ref is made from.
    if sub == "stash" {
        return if matches!(first.unwrap_or(""), "list" | "show" | "apply") {
            None
        } else {
            Some(
                format!("git stash {}", first.unwrap_or("push"))
                    .trim()
                    .to_owned(),
            )
        };
    }
    if sub == "branch" || sub == "tag" {
        let pattern = if sub == "branch" {
            &MOVES_BRANCH
        } else {
            &MOVES_TAG
        };
        return options
            .iter()
            .find(|w| is(pattern, w))
            .map(|moved| format!("git {sub} {moved}"));
    }
    if sub == "checkout" || sub == "switch" {
        return options
            .iter()
            .find(|w| is(&MOVES_CHECKOUT, w))
            .map(|moved| format!("git {sub} {moved}"));
    }
    if sub == "fetch" || sub == "push" {
        // A push to `.` or a path lands in this repository; to a remote it does not.
        let local = sub == "push" && first.is_some_and(|target| is(&LOCAL_PUSH_TARGET, target));
        let refspec = after
            .iter()
            .skip(1)
            .flatten()
            .find(|word| is(&WRITES_LOCAL_REF, word));
        let moved = if sub == "fetch" {
            refspec
        } else {
            refspec.filter(|_| local)
        };
        return moved.map(|refspec| format!("git {sub} {refspec}"));
    }
    None
}
