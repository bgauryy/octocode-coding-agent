//! What a `find` command deletes: its starting folders, and whether a test before the deletion narrows the files it takes.

use super::destructive::past_keywords;
use super::git_state::nested_scripts;
use super::words::{base, hide, mask, split_commands, unhide, words};
use crate::static_regex;
use regex::Regex;
use std::sync::LazyLock;

/// Words that leave out no file by its name, age, size or owner: options, printing and tests nearly every file passes.
const BROAD: &[&str] = &[
    "-d",
    "-daystart",
    "-depth",
    "-follow",
    "-ignore_readdir_race",
    "-ls",
    "-mount",
    "-noleaf",
    "-nowarn",
    "-print",
    "-print0",
    "-prune",
    "-quit",
    "-readable",
    "-true",
    "-warn",
    "-writable",
    "-x",
    "-xdev",
];
/// The same, with a value after them.
const BROAD_WITH_VALUE: &[&str] = &[
    "-fls",
    "-fprint",
    "-fprint0",
    "-fprintf",
    "-fstype",
    "-maxdepth",
    "-mindepth",
    "-printf",
    "-regextype",
];
/// Tests of a file's kind: files and folders are nearly everything, links alone (`l`) are not.
const KINDS: &[&str] = &["-type", "-xtype"];
/// Tests of a file's name: a pattern every name matches leaves out nothing, a negated one only what it names.
const NAMES: &[&str] = &[
    "-ilname",
    "-iname",
    "-ipath",
    "-iregex",
    "-iwholename",
    "-lname",
    "-name",
    "-path",
    "-regex",
    "-wholename",
];
/// Tests with no value that, negated, leave out only the odd file.
const ODD_FILES: &[&str] = &["-empty", "-executable", "-nogroup", "-nouser"];
/// Actions that run a command on what was found.
const RUNS: &[&str] = &["-exec", "-execdir", "-ok", "-okdir"];

static OPTION: LazyLock<Regex> = LazyLock::new(|| static_regex(r"^-(?:[EHLPXdsx]+|O.*)$"));
/// BSD `-f path`, alone or at the end of a cluster.
static START_OPTION: LazyLock<Regex> = LazyLock::new(|| static_regex(r"^-[EHLPXdsx]*f$"));
static ANY_NAME: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"^(?:(?:\./)?[*?/]*\*[*?/]*|\^?\.[*+]\$?)$"));

#[cfg(test)]
pub(crate) fn touch_static_regexes() {
    let _ = (&*OPTION, &*START_OPTION, &*ANY_NAME);
}

/// A `find` that deletes.
pub(super) struct FindDelete {
    /// The folders it starts in, as masked words; none when it names none and starts in the shell's folder.
    pub(super) starts: Vec<String>,
    /// Nothing before one of its deletions narrows the files it takes.
    pub(super) takes_all: bool,
}

/// One `( … )` of the expression: whether the tests joined by "and" so far narrow the files, and whether each alternative
/// before them did.
struct Group {
    narrows: bool,
    others_narrow: bool,
    negated: bool,
}

impl Group {
    fn new(negated: bool) -> Self {
        Group {
            narrows: false,
            others_narrow: true,
            negated,
        }
    }
}

/// Programs `find -exec` runs to test a file: their exit status leaves files out.
const TESTERS: &[&str] = &[
    "[", "cmp", "diff", "egrep", "fgrep", "grep", "rg", "test", "zgrep",
];

/// The program a command starts, or the first one of the script it gives a shell: a script that starts with another
/// command than `rm` may test each file first.
fn program(command: &str) -> String {
    let run = self::words(command, false);
    let word = unhide(run.first().map_or("", String::as_str));
    let name = base(&word);
    let Some(script) = nested_scripts(name, &run, &[], &[]).into_iter().next() else {
        return name.to_owned();
    };
    let masked = mask(&script, &mut Vec::new());
    split_commands(&masked)
        .first()
        .map_or_else(String::new, |first| program(past_keywords(first)))
}

/// What the command after an `-exec` does to the files found.
enum Run {
    Removes,
    Tests,
    Other,
}

/// What the command starting at `words[at]` does, and the index past its words. With `+` its status is no test.
fn run(words: &[String], at: usize) -> (Run, usize) {
    let end = (at..words.len())
        .find(|end| words[*end] == ";" || (words[*end] == "+" && words[*end - 1] == "{}"))
        .unwrap_or(words.len());
    let command: Vec<String> = words[at.min(end)..end]
        .iter()
        .map(|word| hide(word))
        .collect();
    let program = program(&command.join(" "));
    let runs = if program == "rm" {
        Run::Removes
    } else if TESTERS.contains(&program.as_str()) && words.get(end).is_some_and(|end| end == ";") {
        Run::Tests
    } else {
        Run::Other
    };
    (runs, end + 1)
}

/// Whether the expression deletes, and if so whether one of its deletions takes everything. A test after a deletion
/// comes too late to narrow it.
fn takes_all(words: &[String]) -> Option<bool> {
    let mut outer: Vec<Group> = Vec::new();
    let mut group = Group::new(false);
    let mut negated = false;
    let mut found = None;
    let mut at = 0;
    while at < words.len() {
        let word = words[at].as_str();
        at += 1;
        if matches!(word, "!" | "-not") {
            negated = !negated;
            continue;
        }
        let not = std::mem::take(&mut negated);
        let mut narrows = false;
        let mut deletes = false;
        if word == "(" {
            outer.push(std::mem::replace(&mut group, Group::new(not)));
        } else if word == ")" {
            if let Some(parent) = outer.pop() {
                let closed = std::mem::replace(&mut group, parent);
                narrows = closed.narrows && closed.others_narrow && !closed.negated;
            }
        } else if matches!(word, "-o" | "-or" | ",") {
            group.others_narrow &= group.narrows;
            group.narrows = false;
        } else if word == "-delete" {
            deletes = true;
        } else if RUNS.contains(&word) {
            let (runs, end) = run(words, at);
            deletes = matches!(runs, Run::Removes);
            narrows = !not && matches!(runs, Run::Tests);
            at = end;
        } else if BROAD_WITH_VALUE.contains(&word) {
            at += 1;
        } else if KINDS.contains(&word) {
            narrows = !not && words.get(at).is_some_and(|kind| kind == "l");
            at += 1;
        } else if NAMES.contains(&word) {
            narrows = !not && !words.get(at).is_some_and(|name| ANY_NAME.is_match(name));
            at += 1;
        } else if ODD_FILES.contains(&word) {
            narrows = !not;
        } else if !BROAD.contains(&word) && !matches!(word, "-a" | "-and") {
            narrows = word.starts_with('-');
        }
        group.narrows |= narrows;
        if deletes {
            let narrowed = group.narrows || outer.iter().any(|group| group.narrows);
            found = Some(found.unwrap_or(false) || !narrowed);
        }
    }
    found
}

/// Reads the masked words of a command; `None` when it is no `find` or deletes nothing.
pub(super) fn find_delete(tokens: &[String]) -> Option<FindDelete> {
    if base(tokens.first().map_or("", String::as_str)) != "find" {
        return None;
    }
    let words: Vec<String> = tokens.iter().map(|token| unhide(token)).collect();
    let mut starts: Vec<String> = Vec::new();
    let mut at = 1;
    while let Some(word) = words.get(at) {
        if word == "--" {
            at += 1;
            break;
        }
        if START_OPTION.is_match(word) {
            starts.extend(tokens.get(at + 1).cloned());
            at += 2;
        } else if word == "-D" {
            at += 2;
        } else if OPTION.is_match(word) {
            at += 1;
        } else {
            break;
        }
    }
    let at = at.min(words.len());
    let expression = (at..words.len())
        .find(|at| words[*at].starts_with(['-', '(', '!']))
        .unwrap_or(words.len());
    starts.extend_from_slice(&tokens[at..expression]);
    takes_all(&words[expression..]).map(|takes_all| FindDelete { starts, takes_all })
}
