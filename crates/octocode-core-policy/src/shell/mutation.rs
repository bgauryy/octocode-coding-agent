//! What a shell command writes, moves or removes, by its bash parse: redirections, `tee`, in-place editors,
//! file-moving programs, git and package-manager commands that change the tree, destinations named by options, commands
//! `find -exec` runs, and scripts passed to `sh -c` or `eval`. A policy for read-only roles, not a sandbox. Ports
//! `shell/mutation.ts` and `shell/mutation-types.ts`.

use super::arithmetic::hidden_arithmetic;
use super::awk::awk_effect;
use super::cwd::{Dirs, RELATIVE_AFTER_CD, following_bare_cd, under_directory};
use super::destinations::{
    destinations, git_destinations, literal_command, option_values, without_locations,
};
use super::environment::program_swap;
use super::forms::{
    RunInput, Word, changes_git_config, git_command, has, inline_interpreter, operands_of,
    run_input, script_of, scripted_files,
};
use super::git_forms::{git_ref_move, git_role_global, git_unread};
use super::git_programs::program_setting;
use super::loops::unroll_loops;
use super::readers::{input_may_write, reader_writing_options};
use super::sed::{arithmetic_script, sed_files, sed_in_place, sed_writes};
use super::syntax::{Command, Kind, executables, parse_syntax};
use super::tables::TABLES;
use super::words::{base, wrapped_command};
use super::writers::writer_effect;
use crate::static_regex;
use regex::Regex;
use std::sync::LazyLock;

#[derive(Clone, Debug, Default)]
pub(crate) struct ShellMutation {
    pub(crate) writes: Vec<String>,
    pub(crate) directories: Vec<String>,
    pub(crate) areas: Vec<String>,
    pub(crate) opaque: Vec<String>,
    pub(crate) inline_code: Vec<String>,
    pub(crate) unread: Vec<String>,
    pub(crate) unread_areas: Vec<String>,
    pub(crate) databases: Vec<String>,
    pub(crate) uncertain: bool,
    /// Some uncertainty is a write whose place the line may spell (a computed target, a runner, a moved directory), not
    /// only a reader's script the guard cannot read (`sed -n "$l,$((l+3))p" f`).
    pub(crate) uncertain_target: bool,
    pub(crate) uncertain_because: Option<String>,
    /// Targets the line writes to without spelling the file (`"$F"`, `a.{md,txt}`), as written.
    pub(crate) unplaced_writes: Vec<String>,
    pub(crate) after_directory_change: bool,
    pub(crate) after_unjoined_cd: bool,
    pub(crate) awk_unread: Option<String>,
    pub(crate) program_swap: Option<String>,
    pub(crate) unparsed: bool,
    /// An arithmetic context of the line names a variable whose value the line does not show (it may run code).
    hidden_arithmetic: bool,
    /// Git commands that move a ref every worktree of the repository shares (`git branch -f`, `git update-ref`).
    pub(crate) ref_moves: Vec<String>,
}

#[derive(Clone, Copy)]
enum Into {
    Writes,
    Areas,
    Directories,
    Databases,
    UnreadAreas,
}

fn unsure(found: &mut ShellMutation, because: String) {
    found.uncertain = true;
    found.uncertain_target = true;
    found.uncertain_because.get_or_insert(because);
}

/// A reader's script the guard cannot read: uncertain, though no write target is spelled in the line for it.
fn unsure_script(found: &mut ShellMutation, because: String) {
    found.uncertain = true;
    found.uncertain_because.get_or_insert(because);
}

/// A word spelled from the home directory (`~`, `~/x`, `$HOME/x`) as a `~` path.
pub(crate) fn home_spelling(raw: &str) -> Option<String> {
    let bad = |c: char| "$`*?[\\\"'{}".contains(c);
    if raw == "~"
        || (raw.starts_with("~/") && !raw[2..].chars().any(bad) && !raw[1..].chars().any(bad))
    {
        return Some(raw.to_owned());
    }
    let plain = raw.replace('"', "");
    let rest = plain
        .strip_prefix("${HOME}")
        .or_else(|| plain.strip_prefix("$HOME"))?;
    if rest.is_empty() {
        return Some("~".to_owned());
    }
    (rest.starts_with('/') && !rest.chars().any(|c| "$`*?[\\'{}".contains(c)))
        .then(|| format!("~{rest}"))
}

fn is_absolute(path: &str) -> bool {
    path.starts_with('/')
}

fn place(found: &mut ShellMutation, file: &str, dirs: &Dirs, moved: bool, into: Into) {
    let mut targets: Vec<String> = Vec::new();
    if let Some(dirs) = dirs {
        for dir in dirs {
            targets.push(if file == "." && !dir.is_empty() {
                dir.clone()
            } else {
                under_directory(dir, file)
            });
        }
        if dirs.len() > 1 && dirs.iter().any(|dir| under_directory(dir, file) != file) {
            found.after_unjoined_cd = true;
        }
    } else if moved && !is_absolute(file) && !file.starts_with('~') {
        found.uncertain = true;
        found.uncertain_target = true;
        found.after_directory_change = true;
        return;
    } else {
        targets.push(file.to_owned());
    }
    let list = match into {
        Into::Writes => &mut found.writes,
        Into::Areas => &mut found.areas,
        Into::Directories => &mut found.directories,
        Into::Databases => &mut found.databases,
        Into::UnreadAreas => &mut found.unread_areas,
    };
    list.extend(targets);
}

fn merge(into: &mut ShellMutation, other: ShellMutation, dirs: &Dirs, moved: bool) {
    for file in &other.writes {
        place(into, file, dirs, moved, Into::Writes);
    }
    for file in &other.directories {
        place(into, file, dirs, moved, Into::Directories);
    }
    for area in &other.areas {
        place(into, area, dirs, moved, Into::Areas);
    }
    into.opaque.extend(other.opaque.iter().cloned());
    into.inline_code.extend(other.inline_code.iter().cloned());
    into.unread.extend(other.unread.iter().cloned());
    for area in &other.unread_areas {
        place(into, area, dirs, moved, Into::UnreadAreas);
    }
    for database in &other.databases {
        place(into, database, dirs, moved, Into::Databases);
    }
    into.uncertain = into.uncertain || other.uncertain;
    into.unplaced_writes.extend(other.unplaced_writes);
    if let Some(because) = other.uncertain_because {
        into.uncertain_because.get_or_insert(because);
    }
    if let Some(awk) = other.awk_unread {
        into.awk_unread.get_or_insert(awk);
    }
    if let Some(swap) = other.program_swap {
        into.program_swap.get_or_insert(swap);
    }
    into.ref_moves.extend(other.ref_moves.iter().cloned());
    into.unparsed = into.unparsed || other.unparsed;
    into.after_directory_change = into.after_directory_change || other.after_directory_change;
    into.after_unjoined_cd = into.after_unjoined_cd || other.after_unjoined_cd;
}

static OUTPUT_OPTION: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"^(?:-[a-zA-Z0-9]*o|--output)"));
static GIT_OUTPUT: LazyLock<Regex> = LazyLock::new(|| static_regex(r"^--output(?:=|$)"));
static SYMBOLIC: LazyLock<Regex> = LazyLock::new(|| static_regex(r"^-[a-zA-Z]*s|^--sym"));
static PERL_INPLACE: LazyLock<Regex> = LazyLock::new(|| static_regex(r"^-[a-zA-Z]*i"));
static PERL_SCRIPT: LazyLock<Regex> = LazyLock::new(|| static_regex(r"^-[a-zA-Z]*[eE]$"));
static CURL_OUTPUT: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"^-[a-zA-Z]*[oO]|^--(?:output|remote-name)"));
static TAR_EXTRACT: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"^(?:-[a-zA-Z]*x|x[a-zA-Z]*$|--extract)"));

fn any_match(re: &LazyLock<Regex>, words: &[Word]) -> bool {
    words.iter().flatten().any(|w| re.is_match(w))
}

#[cfg(test)]
pub(crate) fn touch_static_regexes() {
    let _ = (
        &*OUTPUT_OPTION,
        &*GIT_OUTPUT,
        &*SYMBOLIC,
        &*PERL_INPLACE,
        &*PERL_SCRIPT,
        &*CURL_OUTPUT,
        &*TAR_EXTRACT,
    );
}

fn reads_board(rest: &[Word]) -> bool {
    rest.first().and_then(|w| w.as_deref()) == Some("backlog")
        && matches!(rest.get(1).and_then(|w| w.as_deref()), Some("get" | "list"))
}

fn inspect(command: &Command, found: &mut ShellMutation, depth: usize, moved: bool) {
    let literals: Vec<Word> = command
        .tokens
        .iter()
        .map(|t| t.literal.clone().or_else(|| home_spelling(&t.raw)))
        .collect();
    let mut targets: Vec<usize> = Vec::new();
    let mut fed: Vec<(usize, RunInput)> = Vec::new();
    for index in executables(command) {
        match wrapped_command(&literals, index) {
            None => {
                let raw = command.tokens.get(index).map_or("", |t| t.raw.as_str());
                unsure(
                    found,
                    format!(
                        "`{raw}` runs a command the guard cannot read (an expansion after its options)"
                    ),
                );
            }
            Some(real) => {
                if !targets.contains(&real) {
                    targets.push(real);
                }
                match run_input(&literals, index, real) {
                    Some(input) if input.program_from_input => {
                        found
                            .opaque
                            .push(format!("{} running its input", input.runner));
                        unsure(
                            found,
                            format!(
                                "`{}` runs a program named by its input, which the guard cannot read",
                                input.runner
                            ),
                        );
                    }
                    Some(input) => fed.push((real, input)),
                    None => {}
                }
            }
        }
        if !targets.contains(&index) {
            targets.push(index);
        }
    }
    for at in targets {
        let Some(token) = command.tokens.get(at) else {
            continue;
        };
        let Some(program) = literals[at].clone() else {
            unsure(
                found,
                format!(
                    "`{}` is a computed program name: the guard cannot tell which program runs",
                    token.raw
                ),
            );
            continue;
        };
        inspect_program(command, found, depth, moved, at, &literals, &program, &fed);
    }
}

#[allow(clippy::too_many_lines)]
fn inspect_program(
    command: &Command,
    found: &mut ShellMutation,
    depth: usize,
    moved: bool,
    at: usize,
    literals: &[Word],
    program: &str,
    fed: &[(usize, RunInput)],
) {
    let name = base(program);
    let rest: Vec<Word> = literals[at + 1..].to_vec();
    let options: Vec<&str> = rest
        .iter()
        .flatten()
        .map(String::as_str)
        .filter(|w| w.starts_with('-'))
        .collect();
    let operands = operands_of(&if TABLES.package_managers.contains(name) {
        without_locations(&rest)
    } else {
        rest.clone()
    });
    let (sub, after): (Word, Vec<Word>) = if name == "git" {
        git_command(&rest)
    } else {
        (
            operands.first().cloned().flatten(),
            operands.iter().skip(1).cloned().collect(),
        )
    };
    let dirs = &command.dirs;
    let first_unresolved = |found_name: &str| {
        command
            .tokens
            .iter()
            .find(|t| t.literal.is_none())
            .map_or_else(|| found_name.to_owned(), |t| t.raw.clone())
    };
    // `take`: every word is a written path; an unresolved word makes the command uncertain.
    let take = |found: &mut ShellMutation, words: &[Word]| {
        for word in words {
            match word {
                None => {
                    let unresolved = command.tokens.iter().filter(|t| t.literal.is_none());
                    found
                        .unplaced_writes
                        .extend(unresolved.map(|t| t.raw.clone()));
                    unsure(
                        found,
                        format!(
                            "`{}` is an expansion, not a path (a variable, glob or substitution)",
                            first_unresolved(name)
                        ),
                    );
                }
                Some(word) => place(found, word, dirs, moved, Into::Writes),
            }
        }
    };
    let changes = |found: &mut ShellMutation, description: &str, wheres: &[Word]| {
        found.opaque.push(description.to_owned());
        let list: Vec<Word> = if wheres.is_empty() {
            vec![Some(".".to_owned())]
        } else {
            wheres.to_vec()
        };
        for area in list {
            match area {
                None => unsure(
                    found,
                    format!("`{name}` changes a directory named by an expansion"),
                ),
                Some(area) => place(found, &area, dirs, moved, Into::Areas),
            }
        }
    };
    let named = if name == "git" {
        Some(git_destinations(&rest, &sub, &after))
    } else {
        destinations(name, &rest, &operands)
    }
    .unwrap_or_default();
    let awk = awk_effect(name, &rest);
    if name == "git" {
        if let Some(moved) = git_ref_move(&rest, &sub, &after) {
            found.ref_moves.push(moved);
        }
        let setting = literals[..at]
            .iter()
            .flatten()
            .find(|word| program_setting(word).is_some())
            .cloned();
        let before = command
            .assignments
            .iter()
            .find(|(_, raw)| program_setting(raw).is_some())
            .map(|(_, raw)| raw.clone())
            .or(setting);
        if let Some(global) = git_role_global(&rest) {
            found.unread.push(format!("git {global}"));
        } else if let Some(before) = before {
            found.unread.push(format!("{before} git"));
        }
        let raws: Vec<String> = command
            .tokens
            .iter()
            .skip(at + 1)
            .map(|t| t.raw.clone())
            .collect();
        if let Some(unread) = git_unread(&rest, &raws, &sub, &after) {
            found.unread.push(unread);
            let areas: Vec<Word> = if named.areas.is_empty() {
                vec![Some(".".to_owned())]
            } else {
                named.areas.clone()
            };
            for area in areas.into_iter().flatten() {
                place(found, &area, dirs, moved, Into::UnreadAreas);
            }
        }
    }
    if name == "octocode-cli" || (name == "octocode" && !reads_board(&rest)) {
        found.opaque.push(name.to_owned());
    }
    let input = fed
        .iter()
        .find(|(index, _)| *index == at)
        .map(|(_, input)| input);
    if let Some(input) = input.filter(|input| input_may_write(name, &rest, input)) {
        found.opaque.push(format!("{} {name}", input.runner));
        unsure(
            found,
            format!(
                "`{} {name}` takes operands and options from its input",
                input.runner
            ),
        );
    } else if TABLES.all_operands.contains(name) {
        let before = found.writes.len();
        let mut words = operands.clone();
        if name == "mv" {
            words.extend(option_values(&rest, "t", &["--target-directory"]));
        }
        take(found, &words);
        if name == "mkdir" {
            let added: Vec<String> = found.writes[before.min(found.writes.len())..].to_vec();
            found.directories.extend(added);
        }
    } else if TABLES.destination_only.contains(name) {
        let target = option_values(&rest, "t", &["--target-directory"]);
        let hard =
            name == "link" || (name == "ln" && !options.iter().any(|w| SYMBOLIC.is_match(w)));
        if hard {
            let mut words = operands.clone();
            words.extend(target);
            take(found, &words);
        } else if !target.is_empty() {
            take(found, &target);
        } else if let Some(last) = operands.last() {
            take(found, std::slice::from_ref(last));
        }
    } else if name == "sed" {
        if sed_in_place(&rest) {
            changes(found, "sed -i", &[]);
            take(found, &sed_files(&rest));
        }
        // A word that is only text and `$((…))` arithmetic (`sed -n "$((n+1))p" f`) reads as its text with numbers.
        let mut counted = false;
        let spelled: Vec<Word> = rest
            .iter()
            .enumerate()
            .map(|(i, word)| {
                if word.is_some() {
                    return word.clone();
                }
                let plain = (!found.hidden_arithmetic).then_some(()).and_then(|()| {
                    command
                        .tokens
                        .get(at + 1 + i)
                        .and_then(|token| arithmetic_script(&token.raw))
                });
                counted |= plain.is_some();
                plain
            })
            .collect();
        let mut script = sed_writes(&spelled);
        // A number can stand in for no file name: a `w` or `s///w` naming one is not what the line writes.
        if counted && !script.writes.is_empty() {
            script.writes.clear();
            script.unread = Some("names a file by arithmetic".to_owned());
        }
        let writes: Vec<Word> = script.writes.into_iter().map(Some).collect();
        take(found, &writes);
        if let Some(unread) = script.unread {
            unsure_script(found, format!("sed's script {unread}"));
        }
    } else if name == "perl" && options.iter().any(|w| PERL_INPLACE.is_match(w)) {
        changes(found, "perl -i", &[]);
        take(found, &scripted_files(&rest, &PERL_SCRIPT));
    } else if let Some(awk) = awk {
        if found.awk_unread.is_none() {
            found.awk_unread = awk.because.clone();
        }
        if let Some((description, files)) = awk.in_place {
            changes(found, &description, &[]);
            take(found, &files);
        }
    } else if TABLES.opaque_writers.contains(name) {
        take(found, &named.writes);
        if name == "ed" || name == "ex" {
            take(found, &operands);
        }
        if name == "patch" && named.areas.is_empty() && named.writes.is_empty() {
            take(found, &operands.iter().take(1).cloned().collect::<Vec<_>>());
        }
        changes(found, name, &named.areas);
    } else if name == "curl" && options.iter().any(|w| CURL_OUTPUT.is_match(w)) {
        take(found, &named.writes);
        changes(found, "curl -o", &named.areas);
    } else if let Some(effect) = writer_effect(name, &rest) {
        take(found, &effect.writes);
        if !effect.areas.is_empty() {
            changes(found, name, &effect.areas);
        } else if let Some(opaque) = &effect.opaque {
            changes(found, opaque, &[]);
        }
    } else if name == "tar" {
        take(found, &named.writes);
        if any_match(&TAR_EXTRACT, &rest) {
            changes(found, "tar x", &named.areas);
        }
    } else if name == "find"
        && rest
            .iter()
            .flatten()
            .any(|w| TABLES.find_actions.contains(w.as_str()))
    {
        found.opaque.push("find with an action".to_owned());
        take(found, &named.writes);
        for payload in &named.payloads {
            if payload.first().is_none_or(Option::is_none) || depth >= 4 {
                unsure(
                    found,
                    "`find -exec` runs a command the guard cannot read".to_owned(),
                );
            } else {
                inspect(&literal_command(payload, dirs), found, depth + 1, moved);
            }
        }
    } else if !reader_writing_options(name, &reader_words(name, &sub, &rest)).is_empty() {
        let writing = reader_writing_options(name, &reader_words(name, &sub, &rest));
        take(found, &named.writes);
        let output: &Regex = if name == "git" {
            &GIT_OUTPUT
        } else {
            &OUTPUT_OPTION
        };
        let runs = writing
            .iter()
            .find(|option| option.as_str() != "uniq OUTPUT" && !output.is_match(option));
        if let Some(runs) = runs {
            unsure(
                found,
                format!("`{name} {runs}` writes or runs a program the guard cannot place"),
            );
        }
    } else if name == "git" {
        if sub.as_deref() != Some("config") {
            take(found, &named.writes);
        }
        if let Some(unknown) = &named.unknown {
            unsure(found, unknown.clone());
        }
        let sub_name = sub.as_deref();
        let verb = after.first().and_then(|w| w.as_deref()).unwrap_or("");
        if sub_name == Some("config") && changes_git_config(&rest, &after) {
            found.opaque.push("git config".to_owned());
            take(found, &named.writes);
        } else if let Some(sub_name) = sub_name
            && (TABLES.git_mutating.contains(sub_name)
                || (sub_name == "stash" && !matches!(verb, "list" | "show")))
        {
            changes(found, &format!("git {sub_name}"), &named.areas);
        } else if sub_name == Some("worktree")
            && matches!(verb, "add" | "remove" | "move" | "prune")
        {
            changes(found, "git worktree", &named.areas);
        } else if sub_name == Some("format-patch")
            && named.writes.is_empty()
            && named.unknown.is_none()
            && !has(&rest, "--stdout")
        {
            changes(found, "git format-patch", &named.areas);
        }
    } else if TABLES.package_managers.contains(name) {
        package_manager(
            found, depth, moved, name, &rest, &options, &sub, &after, &named, command, &changes,
        );
    } else if inline_interpreter(name, &rest) {
        found
            .inline_code
            .push(format!("{name} running inline code"));
        place(found, ".", dirs, moved, Into::Areas);
    } else if name == "sqlite3" {
        if let Some(Some(database)) = operands.first()
            && !has(&rest, "-readonly")
        {
            place(found, database, dirs, moved, Into::Databases);
        }
    } else if TABLES.shell_programs.contains(name) || name == "eval" {
        let script: Word = if name == "eval" {
            Some(
                operands
                    .iter()
                    .flatten()
                    .cloned()
                    .collect::<Vec<_>>()
                    .join(" "),
            )
        } else {
            script_of(&rest).flatten()
        };
        let unresolved_operand = operands.iter().any(Option::is_none);
        if let Some(script) = script.as_ref().filter(|_| depth < 4 && !unresolved_operand) {
            let inner = shell_mutation(script, depth + 1);
            merge(found, inner, dirs, moved);
        } else if script.is_some() || name == "eval" || has(&rest, "-c") {
            unsure(
                found,
                format!(
                    "`{name}` runs a script the guard cannot read (an expansion, or nested too deep)"
                ),
            );
        } else if operands.is_empty() {
            found
                .opaque
                .push(format!("{name} reading a script from stdin"));
            unsure(
                found,
                format!("`{name}` runs a script from its input, which the guard cannot read"),
            );
        }
    }
}

fn reader_words(name: &str, sub: &Word, rest: &[Word]) -> Vec<String> {
    let mut all: Vec<Word> = Vec::new();
    if name == "git" {
        all.push(sub.clone());
    }
    all.extend(rest.iter().cloned());
    all.into_iter().flatten().collect()
}

#[allow(clippy::too_many_arguments)]
fn package_manager(
    found: &mut ShellMutation,
    depth: usize,
    moved: bool,
    name: &str,
    rest: &[Word],
    options: &[&str],
    sub: &Word,
    after: &[Word],
    named: &super::destinations::Destinations,
    command: &Command,
    changes: &dyn Fn(&mut ShellMutation, &str, &[Word]),
) {
    let first_after = after.first().and_then(|w| w.as_deref()).unwrap_or("");
    let changed: Option<String> = match sub {
        None if name == "yarn" && options.is_empty() => Some("yarn install".to_owned()),
        Some(sub)
            if TABLES.package_mutating.contains(sub.as_str())
                || (sub == "global" && TABLES.package_mutating.contains(first_after)) =>
        {
            Some(format!("{name} {sub}"))
        }
        Some(sub)
            if TABLES
                .package_config_writes
                .get(sub.as_str())
                .is_some_and(|set| set.contains(first_after)) =>
        {
            Some(format!("{name} {sub} {first_after}"))
        }
        _ => None,
    };
    if let Some(changed) = &changed {
        changes(found, changed, &named.areas);
        if let Some(unknown) = &named.unknown {
            unsure(found, unknown.clone());
        }
    }
    if let Some(sub) = sub
        && TABLES.package_runners.contains(sub.as_str())
    {
        let from = rest
            .iter()
            .position(|w| w.as_deref() == Some(sub.as_str()))
            .map_or(0, |p| p + 1);
        let tail = &rest[from..];
        let payload: &[Word] = if tail.first().and_then(|w| w.as_deref()) == Some("--") {
            &tail[1..]
        } else {
            tail
        };
        if payload.first().is_none_or(Option::is_none)
            || payload[0].as_deref().is_some_and(|w| w.starts_with('-'))
            || depth >= 4
        {
            unsure(
                found,
                format!("`{name} {sub}` runs a command the guard cannot read"),
            );
        } else {
            inspect(
                &literal_command(payload, &command.dirs),
                found,
                depth + 1,
                moved,
            );
        }
    }
}

/// What `command` writes, moves or removes, by its bash parse. A command made only of read-only programs has no effect;
/// one the parser cannot read at all is `uncertain`.
pub(crate) fn shell_mutation(command: &str, depth: usize) -> ShellMutation {
    let mut found = ShellMutation::default();
    let tree = super::ast::parse_tree(command);
    if super::readers::read_only_command_with_tree(command, false, tree.as_ref()) {
        return found;
    }
    let source = unroll_loops(&if depth == 0 {
        following_bare_cd(command)
    } else {
        command.to_owned()
    });
    let syntax = if source == command {
        super::syntax::parse_syntax_with_tree(&source, tree.as_ref())
    } else {
        parse_syntax(&source)
    };
    found.unparsed = syntax.incomplete;
    if let Some(t) = tree.as_ref() {
        let ast = super::ast::Ast { src: command };
        let root = t.root_node();
        if let Some(swap) = program_swap(ast, root, true) {
            found.program_swap = Some(swap);
        }
        found.hidden_arithmetic = hidden_arithmetic(ast, root).is_some();
    } else {
        found.hidden_arithmetic = true;
    }
    let moved = syntax.commands.iter().any(|part| part.moves_directory);
    for target in &syntax.targets {
        if target.kind != Kind::Write || target.policy_only {
            continue;
        }
        let relative = target.uncertain.as_deref() == Some(RELATIVE_AFTER_CD);
        let followed = relative && target.dirs.is_some();
        let home = if relative {
            None
        } else {
            home_spelling(&target.raw)
        };
        if let Some(home) = home {
            place(&mut found, &home, &target.dirs, moved, Into::Writes);
        } else if target.path.is_none() || (target.uncertain.is_some() && !followed) {
            found.uncertain = true;
            found.uncertain_target = true;
            if relative {
                found.after_directory_change = true;
            } else {
                found.unplaced_writes.push(target.raw.clone());
                unsure(
                    &mut found,
                    format!(
                        "`{}` is not a plain path ({})",
                        target.raw,
                        target
                            .uncertain
                            .as_deref()
                            .unwrap_or("a variable, glob or substitution")
                    ),
                );
            }
        } else if let Some(path) = &target.path {
            place(&mut found, path, &target.dirs, moved, Into::Writes);
        }
    }
    for part in &syntax.commands {
        inspect(part, &mut found, depth, moved);
    }
    let count =
        |list: &[String], file: &str| list.iter().filter(|entry| entry.as_str() == file).count();
    let mut unique_dirs: Vec<String> = Vec::new();
    for dir in &found.directories {
        if !unique_dirs.contains(dir) {
            unique_dirs.push(dir.clone());
        }
    }
    let directories: Vec<String> = unique_dirs
        .into_iter()
        .filter(|file| count(&found.writes, file) == count(&found.directories, file))
        .collect();
    found.directories = directories;
    found.writes = dedupe(&found.writes);
    found.areas = dedupe(&found.areas);
    found.unread_areas = dedupe(&found.unread_areas);
    found.databases = dedupe(&found.databases);
    found.unplaced_writes = dedupe(&found.unplaced_writes);
    found
}

fn dedupe(list: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for item in list {
        if !out.contains(item) {
            out.push(item.clone());
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writers_name_what_they_change() {
        assert_eq!(shell_mutation("rm a b", 0).writes, vec!["a", "b"]);
        assert_eq!(
            shell_mutation("echo hi > out.txt", 0).writes,
            vec!["out.txt"]
        );
        assert_eq!(shell_mutation("cp a b", 0).writes, vec!["b"]);
        assert!(
            shell_mutation("git commit -m x", 0)
                .opaque
                .contains(&"git commit".to_owned())
        );
        assert!(
            shell_mutation("sed -i s/a/b/ f", 0)
                .writes
                .contains(&"f".to_owned())
        );
    }

    #[test]
    fn a_reader_changes_nothing_and_a_computed_program_is_uncertain() {
        let reads = shell_mutation("ls -la | head", 0);
        assert!(reads.writes.is_empty() && !reads.uncertain);
        assert!(shell_mutation("$CMD a b", 0).uncertain);
        assert!(
            shell_mutation("bash -c 'rm x'", 0)
                .writes
                .contains(&"x".to_owned())
        );
    }
}
