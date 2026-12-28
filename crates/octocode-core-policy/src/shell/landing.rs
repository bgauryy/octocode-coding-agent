//! The git commands in a bash command line that land commits on a branch, and where they act, for the `worktree.merge`
//! ask (`permission/landing.ts`; `gitLandings` is the contract). Read through the bash parse: wrappers, lists, `cd`,
//! `git -C`, `git -c`, `sh -c`, `eval`, a shell's heredoc, herestring or piped `echo` (as `git_state.rs` reads them) and
//! `find -exec`. It is a guard against mistakes, not a boundary: a script, a git alias, a computed program word or a
//! directory the parse cannot follow is not seen, and yields nothing rather than a guess.

use super::cwd::{following_bare_cd, under_directory};
use super::destinations::{destinations, git_location, literal_command, option_values};
use super::forms::{Word, git_options_end, operands_of, script_of};
use super::git_state::{fed_to_pipe, nested_scripts};
use super::mutation::home_spelling;
use super::syntax::{Command, executables, parse_syntax};
use super::tables::TABLES;
use super::words::{base, mask, split_separators, unhide, words, wrapped_command};
use crate::static_regex;
use regex::Regex;
use serde::Serialize;
use std::collections::HashMap;
use std::path::Path;
use std::sync::LazyLock;

const MAX_NESTING: usize = 4;
const PRINTS: [&str; 2] = ["--help", "-h"];
/// `git switch` / `git checkout` options whose value names a branch made at that moment.
const CREATES: [&str; 7] = [
    "-b",
    "-B",
    "-c",
    "-C",
    "--create",
    "--force-create",
    "--orphan",
];
const RESET_MODES: [&str; 5] = ["--hard", "--soft", "--mixed", "--merge", "--keep"];
const HEADS: &str = "refs/heads/";
/// Options of `git push` and `git fetch` whose value is the next word, so it is not the remote.
const PUSH_VALUES: [&str; 15] = [
    "--repo",
    "-o",
    "--push-option",
    "--receive-pack",
    "--exec",
    "--upload-pack",
    "--depth",
    "--deepen",
    "-j",
    "--jobs",
    "--shallow-since",
    "--shallow-exclude",
    "--refmap",
    "--filter",
    "--server-option",
];
/// `git rebase` options whose value is the next word, so it is not the upstream or the branch.
const REBASE_VALUES: [&str; 9] = [
    "--onto",
    "-s",
    "--strategy",
    "-X",
    "--strategy-option",
    "-x",
    "--exec",
    "-C",
    "--whitespace",
];

/// A commit-ish no pathspec reads as: `HEAD~1`, `HEAD^`, `@{u}`, `ORIG_HEAD` or a hash.
static COMMITISH: LazyLock<Regex> = LazyLock::new(|| {
    static_regex(r"^(?:(?:HEAD|@)(?:[~^]\d*|@\{.*\})|[0-9a-f]{7,40}|(?:ORIG|FETCH|MERGE)_HEAD)")
});
static SHORTS: LazyLock<Regex> = LazyLock::new(|| static_regex(r"^-[a-zA-Z]+$"));
static UPSTREAM_SHORT: LazyLock<Regex> = LazyLock::new(|| static_regex(r"^-[a-zA-Z]*u$"));

fn is(re: &LazyLock<Regex>, text: &str) -> bool {
    re.is_match(text)
}

#[cfg(test)]
pub(crate) fn touch_static_regexes() {
    let _ = (&*COMMITISH, &*SHORTS, &*UPSTREAM_SHORT);
}

/// Each landing subcommand, with the options that start no landing: they manage one already under way or print.
fn idle_options(sub: &str) -> Option<&'static [&'static str]> {
    Some(match sub {
        "merge" => &["--abort", "--continue", "--quit"],
        "pull" => &["--dry-run"],
        "rebase" => &[
            "--abort",
            "--continue",
            "--skip",
            "--quit",
            "--edit-todo",
            "--show-current-patch",
        ],
        "cherry-pick" | "revert" => &["--abort", "--continue", "--skip", "--quit"],
        "am" => &[
            "--abort",
            "--continue",
            "--skip",
            "--quit",
            "--resolved",
            "-r",
            "--show-current-patch",
        ],
        _ => return None,
    })
}

/// The branch an earlier `git switch` or `git checkout` on the same line leaves the checkout on (`SwitchedBranch`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub(crate) struct SwitchedBranch {
    pub name: String,
    /// The line makes it (`-c`, `-b`), so no ref says it exists yet.
    pub created: bool,
}

/// One landing git command (`GitLanding`).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GitLanding {
    /// `git merge`, `git pull`…
    pub command: String,
    /// Where it acts, spelled as the line spells it: `""` is the command's own directory.
    pub dirs: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub switched_to: Option<SwitchedBranch>,
}

fn before(words: &[Word]) -> &[Word] {
    match words.iter().position(|w| w.as_deref() == Some("--")) {
        Some(end) => &words[..end],
        None => words,
    }
}

fn has(words: &[Word], wanted: &str) -> bool {
    words.iter().any(|w| w.as_deref() == Some(wanted))
}

/// Whether a landing subcommand's words start one (no management or printing option).
fn starts_landing(sub: &str, words: &[Word]) -> bool {
    let idle: Vec<&str> = idle_options(sub)
        .unwrap_or(&[])
        .iter()
        .chain(PRINTS.iter())
        .copied()
        .collect();
    !before(words).iter().flatten().any(|word| {
        idle.iter()
            .any(|form| word == form || word.starts_with(&format!("{form}=")))
    })
}

/// The operands of `words` (before `--` and after it), leaving out each option's value for the options in `valued`.
fn operands_skipping(words: &[Word], valued: impl Fn(&str) -> bool) -> Vec<Word> {
    let mut operands = Vec::new();
    let mut options = true;
    let mut at = 0;
    while at < words.len() {
        let word = words[at].as_deref();
        if options && word == Some("--") {
            options = false;
        } else if options && word.is_some_and(&valued) {
            at += 1;
        } else if !options || word.is_none_or(|w| !w.starts_with('-')) {
            operands.push(words[at].clone());
        }
        at += 1;
    }
    operands
}

fn named(name: &str) -> SwitchedBranch {
    SwitchedBranch {
        name: name.to_owned(),
        created: true,
    }
}

/// The branch name of a ref or refspec destination; `None` for any other ref.
fn head_of(target: &str) -> Option<&str> {
    if let Some(name) = target.strip_prefix(HEADS) {
        Some(name)
    } else if target.starts_with("refs/") {
        None
    } else {
        Some(target)
    }
}

/// `git branch -f <name>`, and `-M`/`-C`: the branch it resets.
fn branch_moved(words: &[Word]) -> Vec<Option<SwitchedBranch>> {
    let options = before(words);
    let shorts: Vec<&str> = options
        .iter()
        .flatten()
        .map(String::as_str)
        .filter(|w| is(&SHORTS, w))
        .collect();
    let has_any = |letters: &str, long: &[&str]| {
        shorts
            .iter()
            .any(|w| w.chars().any(|c| letters.contains(c)))
            || options
                .iter()
                .any(|w| long.contains(&w.as_deref().unwrap_or("")))
    };
    if has_any("dD", &["--delete"]) || !has_any("fMC", &["--force"]) {
        return Vec::new();
    }
    let operands = operands_skipping(words, |option| {
        option == "--set-upstream-to" || is(&UPSTREAM_SHORT, option)
    });
    let target = if has_any("mMcC", &["--move", "--copy"]) {
        operands.last()
    } else {
        operands.first()
    };
    match target {
        Some(Some(target)) => vec![Some(named(target))],
        _ => Vec::new(),
    }
}

/// `git update-ref <ref> <new>` (and `-d`): the branch a `refs/heads/…` ref names, or the current one for `HEAD`.
fn update_ref_moved(words: &[Word]) -> Vec<Option<SwitchedBranch>> {
    let Some(Some(target)) = operands_skipping(words, |option| option == "-m")
        .first()
        .cloned()
    else {
        return Vec::new();
    };
    if target == "HEAD" {
        return if has(before(words), "--no-deref") {
            Vec::new()
        } else {
            vec![None]
        };
    }
    target
        .strip_prefix(HEADS)
        .map(|name| vec![Some(named(name))])
        .unwrap_or_default()
}

/// `git push . <src>:<branch>` and `git fetch . <src>:<branch>`: the local branches the refspecs write.
fn local_refspecs(words: &[Word]) -> Vec<Option<SwitchedBranch>> {
    let operands = operands_skipping(words, |option| PUSH_VALUES.contains(&option));
    let Some((remote, specs)) = operands.split_first() else {
        return Vec::new();
    };
    if !matches!(remote.as_deref(), Some("." | "./")) {
        return Vec::new();
    }
    let deleting = before(words)
        .iter()
        .any(|w| matches!(w.as_deref(), Some("--delete" | "-d")));
    let mut moved = Vec::new();
    for spec in specs.iter().flatten() {
        let bare = spec.strip_prefix('+').unwrap_or(spec);
        let target = match bare.rfind(':') {
            Some(colon) => &bare[colon + 1..],
            None if deleting => bare,
            None => "",
        };
        if let Some(name) = Some(target).filter(|t| !t.is_empty()).and_then(head_of)
            && !name.is_empty()
        {
            moved.push(Some(named(name)));
        }
    }
    moved
}

/// Whether `git reset` moves the branch: it names a commit-ish.
fn reset_moves(words: &[Word]) -> bool {
    if let Some(end) = words.iter().position(|w| w.as_deref() == Some("--"))
        && end + 1 < words.len()
    {
        return false;
    }
    let options = before(words);
    if options
        .iter()
        .flatten()
        .any(|w| w == "-p" || w == "--patch" || w.starts_with("--pathspec-from-file"))
    {
        return false;
    }
    let operands = operands_of(options);
    let Some(target) = operands.first() else {
        return false;
    };
    if matches!(target.as_deref(), Some("HEAD" | "@")) {
        return false;
    }
    if options
        .iter()
        .any(|w| RESET_MODES.contains(&w.as_deref().unwrap_or("")))
    {
        return true;
    }
    target.as_deref().is_some_and(|t| is(&COMMITISH, t))
}

/// The commands that move a branch without a merge: what they name (a branch, or `None` for the current one).
fn ref_moves(sub: &str, words: &[Word]) -> Option<Vec<Option<SwitchedBranch>>> {
    Some(match sub {
        "branch" => branch_moved(words),
        "update-ref" => update_ref_moved(words),
        "push" | "fetch" => local_refspecs(words),
        "reset" => {
            if reset_moves(words) {
                vec![None]
            } else {
                Vec::new()
            }
        }
        _ => return None,
    })
}

/// The branch `git switch` / `git checkout` leaves HEAD on; `None` for one that restores paths or names no branch.
fn switch_of(words: &[Word]) -> Option<SwitchedBranch> {
    if has(words, "--") || has(words, ".") {
        return None;
    }
    if has(words, "--detach") || has(words, "-d") {
        return Some(named("HEAD"));
    }
    let name = operands_of(words).first().cloned().flatten()?;
    Some(SwitchedBranch {
        name,
        created: words
            .iter()
            .any(|w| CREATES.contains(&w.as_deref().unwrap_or(""))),
    })
}

/// The branch `git rebase <upstream> <branch>` checks out first (`--root <branch>` has no upstream).
fn rebase_branch(words: &[Word]) -> Option<SwitchedBranch> {
    let options = before(words);
    let mut operands: Vec<Word> = Vec::new();
    let mut at = 0;
    while at < options.len() {
        let word = options[at].as_deref();
        if word.is_some_and(|w| REBASE_VALUES.contains(&w)) {
            at += 1;
        } else if word.is_none_or(|w| !w.starts_with('-')) {
            operands.push(options[at].clone());
        }
        at += 1;
    }
    let index = usize::from(!has(options, "--root"));
    Some(SwitchedBranch {
        name: operands.get(index).cloned().flatten()?,
        created: false,
    })
}

/// The checkout a `.git` folder belongs to; `None` for any other git directory.
fn checkout_of_git_dir(dir: &str) -> Option<String> {
    let path = Path::new(dir);
    (path.file_name().is_some_and(|name| name == ".git")).then(|| {
        let parent = path.parent().map_or("", |p| p.to_str().unwrap_or(""));
        if parent.is_empty() { "." } else { parent }.to_owned()
    })
}

/// A value that is set (`Some(Some)`), computed by the shell (`Some(None)`) or not set (`None`).
type Setting = Option<Word>;

/// A `GIT_DIR=…` or `GIT_WORK_TREE=…` set for the command.
fn setting(settings: &[String], name: &str) -> Setting {
    let found = settings
        .iter()
        .find(|each| each.starts_with(&format!("{name}=")))?;
    let value = &found[name.len() + 1..];
    let value = ['"', '\'']
        .iter()
        .find_map(|q| {
            (value.len() >= 2 && value.starts_with(*q) && value.ends_with(*q))
                .then(|| &value[1..value.len() - 1])
        })
        .unwrap_or(value);
    Some((!value.contains(['$', '`'])).then(|| value.to_owned()))
}

/// Where a git call acts: `-C`, `--work-tree` or `--git-dir` (or their variables) under the directories the line is in.
fn git_dirs(command: &Command, globals: &[Word], settings: &[String]) -> Option<Vec<String>> {
    let location = git_location(globals)?;
    let dirs = command.dirs.as_ref()?;
    let lookup = |option: &str, variable: &str| -> Setting {
        let values = option_values(globals, "", &[option]);
        match values.first() {
            Some(value) => Some(value.clone()),
            None => setting(settings, variable),
        }
    };
    let work_tree = lookup("--work-tree", "GIT_WORK_TREE");
    let git_dir = lookup("--git-dir", "GIT_DIR");
    let checkout: Option<String> = match (work_tree, git_dir) {
        (Some(None), _) | (_, Some(None)) => return None,
        (Some(Some(tree)), _) => Some(tree),
        (None, None) => None,
        (None, Some(Some(dir))) => Some(checkout_of_git_dir(&dir)?),
    };
    let repository = match checkout {
        None => location,
        Some(checkout) => under_directory(&location, &checkout),
    };
    Some(
        dirs.iter()
            .map(|dir| {
                if repository.is_empty() {
                    dir.clone()
                } else {
                    under_directory(dir, &repository)
                }
            })
            .collect(),
    )
}

/// For each shell given no `-c`, in line order, the scripts it reads on standard input (`git_state.rs` reading).
pub(super) fn stdin_feeds(text: &str) -> Vec<Vec<String>> {
    let mut bodies = Vec::new();
    let parts = split_separators(&mask(text, &mut bodies));
    let mut feeds = Vec::new();
    let mut piped: Vec<String> = Vec::new();
    let mut at = 0;
    while at < parts.len() {
        let tokens = words(&parts[at], false);
        let from_pipe = if at > 0 && parts[at - 1] == "|" {
            std::mem::take(&mut piped)
        } else {
            Vec::new()
        };
        piped = fed_to_pipe(&tokens, &bodies);
        let name = base(&unhide(tokens.first().map_or("", String::as_str))).to_owned();
        let unhidden: Vec<Word> = tokens.iter().map(|t| Some(unhide(t))).collect();
        if TABLES.shell_programs.contains(name.as_str()) && script_of(&unhidden).flatten().is_none()
        {
            feeds.push(nested_scripts(&name, &tokens, &bodies, &from_pipe));
        }
        at += 2;
    }
    feeds
}

struct Feeds {
    feeds: Vec<Vec<String>>,
    next: usize,
    landings: Vec<GitLanding>,
}

struct Line<'a> {
    depth: usize,
    switched: &'a mut HashMap<String, SwitchedBranch>,
    found: &'a mut Vec<GitLanding>,
    stdin: &'a mut Feeds,
}

fn landings_in(script: &str, depth: usize) -> Vec<GitLanding> {
    let mut found = Vec::new();
    let mut switched = HashMap::new();
    let text = if depth == 0 {
        following_bare_cd(script)
    } else {
        script.to_owned()
    };
    let mut stdin = Feeds {
        feeds: stdin_feeds(&text),
        next: 0,
        landings: Vec::new(),
    };
    for part in parse_syntax(&text).commands {
        part_landings(
            &part,
            &mut Line {
                depth,
                switched: &mut switched,
                found: &mut found,
                stdin: &mut stdin,
            },
        );
    }
    // Which shell reads which feed is known only when both readings count the same shells.
    if stdin.next == stdin.feeds.len() {
        found.extend(stdin.landings);
    }
    found
}

fn placed_under(dirs: Option<&Vec<String>>, root: &Word) -> Option<Vec<String>> {
    let (dirs, root) = (dirs?, root.as_deref()?);
    Some(dirs.iter().map(|dir| under_directory(dir, root)).collect())
}

/// The landings of one simple command.
#[allow(clippy::too_many_lines)]
fn part_landings(part: &Command, line: &mut Line<'_>) {
    let literals: Vec<Word> = part
        .tokens
        .iter()
        .map(|word| word.literal.clone().or_else(|| home_spelling(&word.raw)))
        .collect();
    let mut programs: Vec<usize> = Vec::new();
    for index in executables(part) {
        if !programs.contains(&index) {
            programs.push(index);
        }
        if let Some(real) = wrapped_command(&literals, index)
            && !programs.contains(&real)
        {
            programs.push(real);
        }
    }
    for at in programs {
        let Some(Some(program)) = literals.get(at) else {
            continue;
        };
        let name = base(program).to_owned();
        let rest = &literals[at + 1..];
        if name == "git" {
            let end = git_options_end(rest);
            let Some(Some(sub)) = rest.get(end).cloned() else {
                continue;
            };
            let settings: Vec<String> = part
                .assignments
                .iter()
                .map(|(_, raw)| raw.clone())
                .chain(literals[..at].iter().flatten().cloned())
                .collect();
            let Some(dirs) = git_dirs(part, &rest[..end], &settings) else {
                continue;
            };
            let words = &rest[end + 1..];
            let key = dirs.join("\0");
            if sub == "switch" || sub == "checkout" {
                let branch = switch_of(words);
                if let Some(branch) = &branch {
                    line.switched.insert(key, branch.clone());
                    // `-B` and `-C` reset an existing branch to the start point, which moves it.
                    if words
                        .iter()
                        .any(|w| matches!(w.as_deref(), Some("-B" | "-C" | "--force-create")))
                    {
                        line.found.push(GitLanding {
                            command: format!("git {sub} -B"),
                            dirs,
                            switched_to: Some(branch.clone()),
                        });
                    }
                }
            } else if let Some(moves) = ref_moves(&sub, words) {
                let current = line.switched.get(&key).cloned();
                for moved in moves {
                    line.found.push(GitLanding {
                        command: format!("git {sub}"),
                        dirs: dirs.clone(),
                        switched_to: moved.or_else(|| current.clone()),
                    });
                }
            } else if idle_options(&sub).is_some() && starts_landing(&sub, words) {
                // `git rebase <upstream> <branch>` switches to `<branch>` first, and leaves HEAD there.
                if sub == "rebase"
                    && let Some(rebased) = rebase_branch(words)
                {
                    line.switched.insert(key.clone(), rebased);
                }
                line.found.push(GitLanding {
                    command: format!("git {sub}"),
                    dirs,
                    switched_to: line.switched.get(&key).cloned(),
                });
            }
        } else if TABLES.shell_programs.contains(name.as_str()) || name == "eval" {
            let script: Word = if name == "eval" {
                if rest.iter().any(Option::is_none) {
                    None
                } else {
                    Some(rest.iter().flatten().cloned().collect::<Vec<_>>().join(" "))
                }
            } else {
                script_of(rest).flatten()
            };
            // A shell given no `-c` takes the next feed, wherever it runs, so the count stays aligned with `stdin_feeds`.
            let fed = script.is_none() && name != "eval";
            let inner: Vec<String> = if fed {
                let feed = line
                    .stdin
                    .feeds
                    .get(line.stdin.next)
                    .cloned()
                    .unwrap_or_default();
                line.stdin.next += 1;
                feed
            } else {
                script.into_iter().collect()
            };
            let Some(outer) = part.dirs.as_ref().filter(|_| line.depth < MAX_NESTING) else {
                continue;
            };
            for landing in inner
                .iter()
                .flat_map(|each| landings_in(each, line.depth + 1))
            {
                let placed = GitLanding {
                    dirs: outer
                        .iter()
                        .flat_map(|dir| {
                            landing
                                .dirs
                                .iter()
                                .map(move |each| under_directory(dir, each))
                        })
                        .collect(),
                    ..landing
                };
                if fed {
                    line.stdin.landings.push(placed);
                } else {
                    line.found.push(placed);
                }
            }
        } else if line.depth < MAX_NESTING && name == "find" {
            // `-exec git merge x ;` runs git where find runs; `-execdir` and `-okdir` run it under each starting point.
            let Some(named) = destinations(&name, rest, &operands_of(rest)) else {
                continue;
            };
            for (index, payload) in named.payloads.iter().enumerate() {
                let under = named.runs_under.get(index).cloned().flatten();
                let dirs = match &under {
                    Some(root) => placed_under(part.dirs.as_ref(), root),
                    None => part.dirs.clone(),
                };
                if payload.first().is_some_and(Option::is_some)
                    && (dirs.is_some() || under.is_none())
                {
                    // A payload's shell reads find's input, never a feed of the line.
                    let mut feeds = Feeds {
                        feeds: Vec::new(),
                        next: 0,
                        landings: Vec::new(),
                    };
                    part_landings(
                        &literal_command(payload, &dirs),
                        &mut Line {
                            depth: line.depth + 1,
                            switched: &mut *line.switched,
                            found: &mut *line.found,
                            stdin: &mut feeds,
                        },
                    );
                }
            }
        }
    }
}

/// The landing git commands of a bash line (`gitLandings`). A line the parser cannot read, or a git call whose
/// directory it cannot place, yields nothing.
pub(crate) fn git_landings(command: &str) -> Vec<GitLanding> {
    landings_in(command, 0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn commands(line: &str) -> Vec<(String, Vec<String>, Option<String>)> {
        git_landings(line)
            .into_iter()
            .map(|l| (l.command, l.dirs, l.switched_to.map(|b| b.name)))
            .collect()
    }

    fn one(
        command: &str,
        dirs: &[&str],
        to: Option<&str>,
    ) -> (String, Vec<String>, Option<String>) {
        (
            command.to_owned(),
            dirs.iter().map(|d| (*d).to_owned()).collect(),
            to.map(str::to_owned),
        )
    }

    #[test]
    fn finds_landings_where_they_act() {
        assert_eq!(
            commands("git merge feat"),
            vec![one("git merge", &[""], None)]
        );
        assert_eq!(
            commands("cd repo && git switch main && git merge feat"),
            vec![one("git merge", &["./repo"], Some("main"))]
        );
        assert_eq!(
            commands("git -C a pull"),
            vec![one("git pull", &["a"], None)]
        );
        assert_eq!(commands("git merge --abort"), vec![]);
        assert_eq!(
            commands("git push . HEAD:main"),
            vec![one("git push", &[""], Some("main"))]
        );
        assert_eq!(commands("git reset HEAD"), vec![]);
        assert_eq!(
            commands("git reset --hard HEAD~1"),
            vec![one("git reset", &[""], None)]
        );
        assert_eq!(
            commands("sh -c 'git rebase main feat'"),
            vec![one("git rebase", &[""], Some("feat"))]
        );
        assert_eq!(
            commands("bash <<'EOF'\ngit cherry-pick x\nEOF"),
            vec![one("git cherry-pick", &[""], None)]
        );
        assert_eq!(commands("$g merge x"), vec![]);
        assert_eq!(
            commands("git branch -f main HEAD"),
            vec![one("git branch", &[""], Some("main"))]
        );
    }
}
