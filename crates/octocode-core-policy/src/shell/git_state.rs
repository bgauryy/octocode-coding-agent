//! Which git calls change the index, history or checked-out files. Ports `permission/shell/git-state.ts`
//! (`gitStateMutation`), the list the git-state step of the gate reads: a subagent in the shared tree may not run one,
//! and the main session is asked before one that discards uncommitted work while a peer shares the checkout. Like the
//! TypeScript it reads the command's words (quotes masked), past wrappers, chains, `eval` and the scripts of `sh -c`,
//! a heredoc or `echo … | sh`; the lists come from `tables.rs`.

use super::destructive::past_keywords;
use super::forms::takes_option_name;
use super::tables::{LISTS, TABLES};
use super::words::{base, mask, split_separators, unhide, words};
use crate::static_regex;
use regex::Regex;
use std::sync::LazyLock;

const DRY_RUN: &[&str] = &["-n", "--dry-run"];
const WORKTREE_ADD: &str = "git worktree add";

static BODY: LazyLock<Regex> = LazyLock::new(|| static_regex("^\u{2}(\\d+)$"));
static SHELL_SCRIPT_FLAG: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"^-[a-zA-Z]*c[a-zA-Z]*$"));
static SHELL_STDIN_FLAG: LazyLock<Regex> = LazyLock::new(|| static_regex(r"^-[a-zA-Z]*s"));
static REDIRECTS_NEXT: LazyLock<Regex> = LazyLock::new(|| static_regex(r"^\d*(?:<<<|<|>>?|&>)$"));
static SIGNED: LazyLock<Regex> = LazyLock::new(|| static_regex(r"^[-+]"));
static ECHO_FLAG: LazyLock<Regex> = LazyLock::new(|| static_regex(r"^-[neE]+$"));
/// Programs that start a shell as another user, with its script after `-c`.
const USER_SHELLS: &[&str] = &["su", "runuser"];
static REDIRECTION: LazyLock<Regex> = LazyLock::new(|| static_regex(r"^\d*[<>&]"));

fn is(re: &LazyLock<Regex>, text: &str) -> bool {
    re.is_match(text)
}

#[cfg(test)]
pub(crate) fn touch_static_regexes() {
    let _ = (
        &*BODY,
        &*SHELL_SCRIPT_FLAG,
        &*SHELL_STDIN_FLAG,
        &*REDIRECTS_NEXT,
        &*SIGNED,
        &*ECHO_FLAG,
        &*REDIRECTION,
    );
}

fn body_index(token: &str) -> Option<usize> {
    BODY.captures(token)?.get(1)?.as_str().parse().ok()
}

/// Text a command feeds to the next one's standard input: its heredoc or herestring.
pub(super) fn stdin_of(tokens: &[String], bodies: &[String]) -> Vec<String> {
    let mut fed = Vec::new();
    for (at, token) in tokens.iter().enumerate() {
        if let Some(index) = body_index(token) {
            fed.push(bodies.get(index).cloned().unwrap_or_default());
        } else if token == "<<<" {
            fed.push(tokens.get(at + 1).cloned().unwrap_or_default());
        } else if let Some(text) = token.strip_prefix("<<<") {
            fed.push(text.to_owned());
        }
    }
    fed
}

/// What one simple command feeds a pipe into a shell: `echo`/`printf` arguments, or `cat`'s heredoc or herestring.
pub(super) fn fed_to_pipe(tokens: &[String], bodies: &[String]) -> Vec<String> {
    let name = base(&unhide(tokens.first().map_or("", String::as_str))).to_owned();
    if name == "echo" || name == "printf" {
        let flags = tokens[1..]
            .iter()
            .take_while(|token| name == "echo" && is(&ECHO_FLAG, token))
            .count();
        return vec![unhide(&tokens[1 + flags..].join(" "))];
    }
    if name == "cat" {
        return stdin_of(tokens, bodies)
            .iter()
            .map(|text| unhide(text))
            .collect();
    }
    Vec::new()
}

/// The script after a shell's `-c`: the first word past the options that may follow it.
fn script_after_flag(tokens: &[String], flag: usize) -> String {
    // `-ceuo pipefail 'script'`: the cluster's own value comes first.
    let width = |token: &str| if takes_option_name(token) { 2 } else { 1 };
    let mut at = flag + width(&tokens[flag]);
    while let Some(token) = tokens.get(at) {
        if token == "--" {
            at += 1;
            break;
        }
        if !is(&SIGNED, token) {
            break;
        }
        at += width(token);
    }
    tokens.get(at).cloned().unwrap_or_default()
}

/// The script `su -c` runs.
fn user_shell_script(tokens: &[String]) -> Option<String> {
    tokens.iter().enumerate().find_map(|(at, token)| {
        if let Some(script) = token.strip_prefix("--command=") {
            return Some(script.to_owned());
        }
        (token == "-c" || token == "--command")
            .then(|| tokens.get(at + 1).cloned())
            .flatten()
    })
}

/// For a shell command: the script it runs from `-c` (`Some`), or whether it reads its script from standard input.
fn shell_script(tokens: &[String]) -> (Option<String>, bool) {
    let mut at = 1;
    while at < tokens.len() {
        let token = tokens[at].as_str();
        if token == "--" {
            return (None, at + 1 >= tokens.len());
        }
        if is(&SHELL_SCRIPT_FLAG, token) {
            return (Some(script_after_flag(tokens, at)), false);
        }
        if is(&SHELL_STDIN_FLAG, token) {
            return (None, true);
        }
        // Option values and redirection targets (`-o pipefail`, `> log`, `<<< text`) are not a script file.
        if takes_option_name(token) || is(&REDIRECTS_NEXT, token) {
            at += 1;
        } else if !is(&SIGNED, token) && body_index(token).is_none() && !is(&REDIRECTION, token) {
            return (None, false);
        }
        at += 1;
    }
    (None, true)
}

/// The scripts one simple command runs in a nested shell: `eval`'s arguments, the script of `su -c`, and a shell's `-c`
/// script or, when it reads standard input, its heredoc, herestring and `from_pipe` (what the previous command in a
/// pipe emitted).
pub(super) fn nested_scripts(
    name: &str,
    tokens: &[String],
    bodies: &[String],
    from_pipe: &[String],
) -> Vec<String> {
    let mut scripts = Vec::new();
    if name == "eval" {
        let joined: Vec<String> = tokens[1..].iter().map(|t| unhide(t)).collect();
        scripts.push(joined.join(" "));
    }
    if USER_SHELLS.contains(&name) {
        scripts.extend(user_shell_script(tokens).map(|script| unhide(&script)));
    }
    if TABLES.shells.contains(name) {
        let (script, stdin) = shell_script(tokens);
        if let Some(script) = script {
            scripts.push(unhide(&script));
        }
        if stdin {
            scripts.extend(stdin_of(tokens, bodies).iter().map(|text| unhide(text)));
            scripts.extend(from_pipe.iter().cloned());
        }
    }
    scripts
}

/// The subcommand and its arguments of a `git …` command's words, past `git`'s own options.
fn git_call(tokens: &[String]) -> Option<(&str, &[String])> {
    if base(tokens.first().map_or("", String::as_str)) != "git" {
        return None;
    }
    let mut at = 1;
    while at < tokens.len() && tokens[at].starts_with('-') {
        at += if LISTS.git_state.option_args.contains(tokens[at].as_str()) {
            2
        } else {
            1
        };
    }
    let sub = tokens.get(at).filter(|sub| !sub.is_empty())?;
    Some((sub.as_str(), tokens.get(at + 1..).unwrap_or(&[])))
}

/// Whether `git switch` / `git checkout` (with neither `--` nor `.`) moves HEAD or rewrites files: any operand does (a
/// branch, a start point, `-` or a path), as does `--orphan`; a bare call or a new branch at HEAD does not.
fn switches_tree(rest: &[String]) -> bool {
    if rest
        .iter()
        .any(|token| token == "--orphan" || token.starts_with("--orphan="))
    {
        return true;
    }
    let mut operands = 0;
    let mut at = 0;
    while at < rest.len() {
        if LISTS.git_state.branch_create.contains(rest[at].as_str()) {
            at += 1;
        } else if rest[at] == "-" || !rest[at].starts_with('-') {
            operands += 1;
        }
        at += 1;
    }
    operands > 0
}

/// The git index, history or checked-out tree mutation one simple command's words make (`git add`, `git commit`,
/// `git stash`, `git reset`, `git merge`, `git switch main`, `git checkout -- <path>`...), else `None`. A dry run, the
/// reading `git stash` subcommands and a new branch at HEAD (`git switch -c x`) are not mutations.
fn mutation_of(tokens: &[String]) -> Option<String> {
    let (sub, rest) = git_call(tokens)?;
    let dry = rest.iter().any(|token| DRY_RUN.contains(&token.as_str()));
    if LISTS.git_state.tree_changes.contains(sub) && !dry {
        return Some(format!("git {sub}"));
    }
    if LISTS.git_state.history_changes.contains(sub) {
        return Some(format!("git {sub}"));
    }
    if sub == "worktree" && rest.first().map(String::as_str) == Some("add") {
        return Some(WORKTREE_ADD.to_owned());
    }
    if sub == "stash" {
        let verb = rest.iter().find(|token| !token.starts_with('-'));
        return match verb {
            Some(verb) if LISTS.git_state.stash_reads.contains(verb.as_str()) => None,
            Some(verb) => Some(format!("git stash {verb}")),
            None => Some("git stash".to_owned()),
        };
    }
    // `git checkout -- <path>`, `git checkout <ref> -- <path>` and `git checkout .` overwrite files from the index or a ref.
    if sub == "checkout" && rest.iter().any(|token| token == "--" || token == ".") {
        return Some("git checkout -- <path>".to_owned());
    }
    if (sub == "checkout" || sub == "switch") && switches_tree(rest) {
        return Some(if sub == "switch" {
            "git switch".to_owned()
        } else {
            "git checkout <ref>".to_owned()
        });
    }
    None
}

/// The first git index or history mutation `command` runs (`mutation_of`), else `None`. Like the destructive-command
/// check it reads the command's words, so quoting tricks can get past it.
pub(crate) fn git_state_mutation(command: &str) -> Option<String> {
    git_state_mutation_in(command, 0)
}

fn git_state_mutation_in(command: &str, depth: usize) -> Option<String> {
    // A script nested past a sane depth is refused by the caller's size limits, not read further.
    if depth > 16 {
        return None;
    }
    let mut bodies = Vec::new();
    let masked = mask(command, &mut bodies);
    let parts = split_separators(&masked);
    let mut piped: Vec<String> = Vec::new();
    for at in (0..parts.len()).step_by(2) {
        let tokens = words(past_keywords(&parts[at]), false);
        let from_pipe: Vec<String> = if at > 0 && parts[at - 1] == "|" {
            piped.clone()
        } else {
            Vec::new()
        };
        let name = base(&unhide(tokens.first().map_or("", String::as_str))).to_owned();
        piped = fed_to_pipe(&tokens, &bodies);
        if name.is_empty() || body_index(&name).is_some() {
            continue;
        }
        let plain: Vec<String> = tokens.iter().map(|t| unhide(t)).collect();
        if let Some(found) = mutation_of(&plain) {
            return Some(found);
        }
        for script in nested_scripts(&name, &tokens, &bodies, &from_pipe) {
            if let Some(nested) = git_state_mutation_in(&script, depth + 1) {
                return Some(nested);
            }
        }
    }
    None
}

/// Whether the mutation `git_state_mutation` named discards uncommitted work in the tree (`stash`, `restore`,
/// `checkout -- <path>`), the ones a main session is asked about while a peer shares the checkout.
pub(crate) fn discards_work(found: &str) -> bool {
    ["git stash", "git restore", "git checkout -- <path>"]
        .iter()
        .any(|prefix| found.starts_with(prefix))
}

/// Whether `found` is the worktree creation only a repository's main orchestrator may run.
pub(crate) fn is_worktree_add(found: &str) -> bool {
    found == WORKTREE_ADD
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mutations_are_found_past_wrappers_chains_and_nested_shells() {
        for (command, wanted) in [
            ("git add .", "git add"),
            ("git -C dir commit -m x", "git commit"),
            ("env GIT_X=1 git reset --hard", "git reset"),
            ("cd a && git stash", "git stash"),
            ("git stash pop", "git stash pop"),
            ("echo x | xargs git status; git restore a", "git restore"),
            ("bash -c 'git commit -m x'", "git commit"),
            ("eval git merge main", "git merge"),
            ("echo 'git rm a' | sh", "git rm"),
            ("git checkout -- a", "git checkout -- <path>"),
            ("git checkout .", "git checkout -- <path>"),
            ("git switch main", "git switch"),
            ("git checkout main", "git checkout <ref>"),
            ("git worktree add ../x", "git worktree add"),
        ] {
            assert_eq!(
                git_state_mutation(command).as_deref(),
                Some(wanted),
                "{command}"
            );
        }
    }

    #[test]
    fn mutations_are_found_after_shell_keywords() {
        for (command, wanted) in [
            ("if true; then git stash; fi", "git stash"),
            ("! git reset --hard", "git reset"),
            ("for x in a; do git stash; done", "git stash"),
            ("while ! git commit -m x; do sleep 1; done", "git commit"),
            ("{ git stash; }", "git stash"),
            ("if true; then bash -c 'git stash'; fi", "git stash"),
        ] {
            assert!(
                git_state_mutation(command).is_some_and(|found| found.starts_with(wanted)),
                "{command}"
            );
        }
        for command in [
            "if git status; then git log; fi",
            "for x in a; do git diff; done",
            "echo then git stash",
        ] {
            assert_eq!(git_state_mutation(command), None, "{command}");
        }
    }

    #[test]
    fn reads_dry_runs_and_new_branches_are_not_mutations() {
        for command in [
            "git status",
            "git log --oneline",
            "git diff HEAD",
            "git add -n .",
            "git stash list",
            "git stash show",
            "git switch -c x",
            "git checkout -b x",
            "git worktree list",
            "echo git add",
            "cat a | grep git",
        ] {
            assert_eq!(git_state_mutation(command), None, "{command}");
        }
    }

    #[test]
    fn only_work_discarding_mutations_ask_a_session_with_peers() {
        assert!(discards_work("git stash"));
        assert!(discards_work("git stash pop"));
        assert!(discards_work("git restore"));
        assert!(discards_work("git checkout -- <path>"));
        assert!(!discards_work("git checkout <ref>"));
        assert!(!discards_work("git commit"));
        assert!(is_worktree_add("git worktree add"));
    }
}
