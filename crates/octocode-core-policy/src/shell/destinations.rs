//! Where programs that name their destination in an option or a fixed place write: `dd of=`, `curl -o`, `wget -O`,
//! `rsync`'s last operand, `unzip -d`, `tar`, `git -C`, `git config`'s file, git output options, a package manager's
//! `--prefix`, and `find`'s `-delete` roots, `-fprint` files and `-exec` commands. Ports `shell/destinations.ts`.

use super::cwd::under_directory;
use super::forms::{Word, has};
use super::syntax::{Command, Token};
use crate::static_regex;
use regex::Regex;
use std::sync::LazyLock;

#[derive(Clone, Debug, Default)]
pub(crate) struct Destinations {
    pub(crate) writes: Vec<Word>,
    pub(crate) areas: Vec<Word>,
    pub(crate) unknown: Option<String>,
    pub(crate) payloads: Vec<Vec<Word>>,
    /// By payload: the starting point a `-execdir`/`-okdir` payload runs under (`Some(None)` when unresolved); `None`
    /// for `-exec`/`-ok`, which run where find runs.
    pub(crate) runs_under: Vec<Option<Word>>,
}

fn dest(writes: Vec<Word>, areas: Vec<Word>) -> Destinations {
    Destinations {
        writes,
        areas,
        ..Destinations::default()
    }
}

/// The values of an option: `-o v`, `-ov`, `-xo v`, `--output v`, `--output=v`.
pub(crate) fn option_values(words: &[Word], letters: &str, long: &[&str]) -> Vec<Word> {
    let mut values = Vec::new();
    let mut at = 0;
    while at < words.len() {
        let Some(word) = &words[at] else {
            at += 1;
            continue;
        };
        if word == "--" {
            break;
        }
        let joined = long
            .iter()
            .find(|name| word.starts_with(&format!("{name}=")));
        if long.contains(&word.as_str()) {
            at += 1;
            values.push(words.get(at).cloned().flatten());
        } else if let Some(name) = joined {
            values.push(Some(word[name.len() + 1..].to_owned()));
        } else if !letters.is_empty()
            && word.len() > 1
            && word.starts_with('-')
            && !word.starts_with("--")
            && word[1..]
                .chars()
                .next()
                .is_some_and(|c| c.is_ascii_alphabetic())
        {
            // `^-[a-zA-Z]*?[letters](.*)$`
            let mut found: Option<usize> = None;
            for (offset, c) in word[1..].char_indices() {
                if letters.contains(c) {
                    found = Some(1 + offset + c.len_utf8());
                    break;
                }
                if !c.is_ascii_alphabetic() {
                    break;
                }
            }
            if let Some(rest_at) = found {
                let rest = &word[rest_at..];
                if rest.is_empty() {
                    at += 1;
                    values.push(words.get(at).cloned().flatten());
                } else {
                    values.push(Some(rest.to_owned()));
                }
            }
        }
        at += 1;
    }
    values
}

fn under(location: &Word, file: &Word) -> Word {
    match (location, file) {
        (Some(location), Some(file)) => Some(under_directory(location, file)),
        _ => None,
    }
}

/// The repository directory `git -C a -C b` runs in, or `""` for where it was started.
pub(crate) fn git_location(globals: &[Word]) -> Word {
    let mut location: Word = Some(String::new());
    let mut at = 0;
    while at < globals.len() {
        if globals[at].as_deref() == Some("-C") {
            at += 1;
            let next = globals.get(at).cloned().flatten();
            location = match (&next, &location) {
                (Some(next), Some(location)) => Some(under_directory(location, next)),
                _ => None,
            };
        }
        at += 1;
    }
    location
}

struct Outputs {
    letters: &'static str,
    long: &'static [&'static str],
}

fn git_outputs(words: &[Word], outputs: &Outputs) -> (Vec<Word>, Option<String>) {
    let end = words
        .iter()
        .position(|w| w.as_deref() == Some("--"))
        .unwrap_or(words.len());
    let abbreviated = words[..end].iter().flatten().find(|word| {
        let name = if word.starts_with("--") {
            word.split('=').next().unwrap_or("")
        } else {
            ""
        };
        name.len() > 2
            && !outputs.long.contains(&name)
            && outputs.long.iter().any(|full| full.starts_with(name))
    });
    (
        option_values(words, outputs.letters, outputs.long),
        abbreviated
            .map(|w| format!("`git {w}` abbreviates an output option the guard cannot place")),
    )
}

/// Where a `git` command writes: its `-C` repository, the config file `git config` sets, and the files its
/// subcommand's output options name.
pub(crate) fn git_destinations(rest: &[Word], sub: &Word, after: &[Word]) -> Destinations {
    let sub_at = rest.iter().position(|w| w == sub);
    let globals = &rest[..sub_at.unwrap_or(rest.len())];
    let location = git_location(globals);
    let named = option_values(globals, "", &["--git-dir", "--work-tree"]);
    let mut areas: Vec<Word> = named.iter().map(|dir| under(&location, dir)).collect();
    if location.as_deref().is_some_and(|l| !l.is_empty()) {
        areas.push(location.clone());
    }
    if sub.as_deref() == Some("config") {
        let words = &rest[sub_at.map_or(0, |at| at + 1)..];
        let file = option_values(words, "f", &["--file"]);
        let git_dir = if named.is_empty() {
            None
        } else {
            option_values(globals, "", &["--git-dir"])
                .into_iter()
                .next()
        };
        let config: Word = if has(words, "--global") {
            Some("~/.gitconfig".to_owned())
        } else if has(words, "--system") {
            Some("/etc/gitconfig".to_owned())
        } else {
            let path = match &git_dir {
                None => Some(".git/config".to_owned()),
                Some(Some(dir)) => Some(format!("{dir}/config")),
                Some(None) => None,
            };
            under(&location, &path)
        };
        let writes = if file.is_empty() {
            vec![config]
        } else {
            file.iter().map(|each| under(&location, each)).collect()
        };
        return dest(writes, Vec::new());
    }
    if matches!(sub.as_deref(), Some("clone" | "init")) {
        let target: Word = if sub.as_deref() == Some("clone") {
            if after.len() >= 2 {
                after.last().cloned().flatten()
            } else {
                Some(".".to_owned())
            }
        } else {
            Some(
                after
                    .first()
                    .cloned()
                    .flatten()
                    .unwrap_or_else(|| ".".to_owned()),
            )
        };
        // `after[0] ?? "."`: an unresolved first word is `undefined`, which `??` replaces with ".": same as missing.
        areas.push(under(&location, &target));
    }
    if sub.as_deref() == Some("worktree") {
        areas.extend(after.iter().skip(1).map(|dir| under(&location, dir)));
    }
    let (Some(sub_at), Some(_)) = (sub_at, sub) else {
        return dest(Vec::new(), areas);
    };
    let outputs = match sub.as_deref() {
        Some("archive") => Outputs {
            letters: "o",
            long: &["--output"],
        },
        Some("format-patch") => Outputs {
            letters: "o",
            long: &["--output-directory", "--output"],
        },
        _ => Outputs {
            letters: "",
            long: &["--output"],
        },
    };
    let (writes, unknown) = git_outputs(&rest[sub_at + 1..], &outputs);
    Destinations {
        writes: writes.iter().map(|file| under(&location, file)).collect(),
        areas,
        unknown,
        ..Destinations::default()
    }
}

static ALPHA: LazyLock<Regex> = LazyLock::new(|| static_regex(r"^[a-zA-Z]+$"));

#[cfg(test)]
pub(crate) fn touch_static_regexes() {
    let _ = &*ALPHA;
}

fn tar_destinations(rest: &[Word]) -> Destinations {
    let first = rest.first().cloned().flatten().unwrap_or_default();
    let bundle = if ALPHA.is_match(&first) {
        first
    } else {
        String::new()
    };
    let mut flags = bundle.clone();
    for word in rest.iter().flatten() {
        if word.len() > 1
            && word.starts_with('-')
            && word[1..].chars().all(|c| c.is_ascii_alphabetic())
        {
            flags.push_str(word);
        }
    }
    let has_long = |names: &[&str]| rest.iter().flatten().any(|w| names.contains(&w.as_str()));
    let mut archives = option_values(rest, "f", &["--file"]);
    if bundle.contains('f') {
        archives.push(rest.get(1).cloned().flatten());
    }
    if flags.contains(['c', 'r', 'u', 'A'])
        || has_long(&["--create", "--append", "--update", "--concatenate"])
    {
        return dest(
            archives
                .into_iter()
                .filter(|f| f.as_deref() != Some("-"))
                .collect(),
            Vec::new(),
        );
    }
    if flags.contains('x') || has_long(&["--extract", "--get"]) {
        return dest(Vec::new(), option_values(rest, "C", &["--directory"]));
    }
    dest(Vec::new(), Vec::new())
}

fn find_roots(rest: &[Word]) -> Vec<Word> {
    let mut at = 0;
    loop {
        let word = rest.get(at).and_then(|w| w.as_deref()).unwrap_or("");
        let is_flag = matches!(word, "-H" | "-L" | "-P")
            || (word.starts_with("-O") && word[2..].chars().all(|c| c.is_ascii_digit()));
        if is_flag || word == "-D" {
            at += if word == "-D" { 2 } else { 1 };
        } else {
            break;
        }
    }
    let mut roots = Vec::new();
    while at < rest.len() {
        let word = &rest[at];
        if let Some(w) = word
            && (w.starts_with('-') || matches!(w.as_str(), "(" | "!" | ")" | ","))
        {
            break;
        }
        roots.push(word.clone());
        at += 1;
    }
    if roots.is_empty() {
        vec![Some(".".to_owned())]
    } else {
        roots
    }
}

fn find_destinations(rest: &[Word]) -> Destinations {
    let roots = find_roots(rest);
    let mut found = Destinations::default();
    let mut at = 0;
    while at < rest.len() {
        let word = rest[at].as_deref().unwrap_or("");
        if word == "-delete" {
            found.writes.extend(roots.iter().cloned());
        } else if matches!(word, "-fprint" | "-fprint0" | "-fprintf" | "-fls") {
            at += 1;
            found.writes.push(rest.get(at).cloned().flatten());
        } else if matches!(word, "-exec" | "-execdir" | "-ok" | "-okdir") {
            let end = rest
                .iter()
                .enumerate()
                .position(|(index, each)| index > at && matches!(each.as_deref(), Some(";" | "+")));
            let words = &rest[at + 1..end.unwrap_or(rest.len())];
            for root in &roots {
                found.payloads.push(
                    words
                        .iter()
                        .map(|each| match (each, root) {
                            (None, _) | (_, None) => {
                                if each.as_deref().is_some_and(|e| e.contains("{}")) {
                                    None
                                } else {
                                    each.clone()
                                }
                            }
                            (Some(each), Some(root)) => Some(each.replace("{}", root)),
                        })
                        .collect(),
                );
                found
                    .runs_under
                    .push(matches!(word, "-execdir" | "-okdir").then(|| root.clone()));
            }
            at = end.unwrap_or(rest.len());
        }
        at += 1;
    }
    found
}

/// A command given as words (a `find -exec` payload), run where `dirs` says.
pub(crate) fn literal_command(words: &[Word], dirs: &Option<Vec<String>>) -> Command {
    Command {
        raw: words
            .iter()
            .map(|w| w.as_deref().unwrap_or("$?"))
            .collect::<Vec<_>>()
            .join(" "),
        tokens: words
            .iter()
            .map(|w| Token {
                raw: w.clone().unwrap_or_else(|| "$?".to_owned()),
                literal: w.clone(),
                start: 0,
                end: 0,
            })
            .collect(),
        assignments: Vec::new(),
        ambiguous_redirect: false,
        dirs: dirs.clone(),
        moves_directory: false,
    }
}

const PACKAGE_LOCATIONS: [&str; 4] = ["--prefix", "--cwd", "--dir", "-C"];

/// A package manager's words without its location options and their values.
pub(crate) fn without_locations(rest: &[Word]) -> Vec<Word> {
    rest.iter()
        .enumerate()
        .filter(|(at, word)| {
            !word
                .as_deref()
                .is_some_and(|w| PACKAGE_LOCATIONS.contains(&w))
                && !(*at > 0
                    && rest[at - 1]
                        .as_deref()
                        .is_some_and(|w| PACKAGE_LOCATIONS.contains(&w)))
        })
        .map(|(_, word)| word.clone())
        .collect()
}

/// The destinations of `name` run with `rest`, or `None` for a program this table does not know.
pub(crate) fn destinations(name: &str, rest: &[Word], operands: &[Word]) -> Option<Destinations> {
    Some(match name {
        "dd" => {
            let mut writes: Vec<Word> = rest
                .iter()
                .flatten()
                .filter_map(|w| w.strip_prefix("of=").map(|v| Some(v.to_owned())))
                .collect();
            if rest.iter().any(Option::is_none) {
                writes.push(None);
            }
            dest(writes, Vec::new())
        }
        "curl" => dest(
            option_values(rest, "o", &["--output"]).into_iter().filter(|f| f.as_deref() != Some("-")).collect(),
            option_values(rest, "", &["--output-dir"]),
        ),
        "wget" => dest(
            option_values(rest, "O", &["--output-document"]).into_iter().filter(|f| f.as_deref() != Some("-")).collect(),
            option_values(rest, "P", &["--directory-prefix"]),
        ),
        "rsync" => {
            let target = if operands.len() >= 2 { operands.last().cloned().flatten() } else { None };
            // `host:path` and `rsync://` name another machine.
            let remote = target.as_deref().is_some_and(|t| t.split('/').next().is_some_and(|head| head.contains(':')));
            let writes = if remote || operands.len() < 2 { Vec::new() } else { vec![operands.last().cloned().flatten()] };
            dest(writes, Vec::new())
        }
        "unzip" => dest(Vec::new(), option_values(rest, "d", &[])),
        "patch" => dest(option_values(rest, "o", &["--output"]), option_values(rest, "d", &["--directory"])),
        "sort" => dest(option_values(rest, "o", &["--output"]), Vec::new()),
        "tree" => dest(option_values(rest, "o", &[]), Vec::new()),
        "uniq" => dest(operands.iter().skip(1).take(1).cloned().collect(), Vec::new()),
        "tar" => tar_destinations(rest),
        "find" => find_destinations(rest),
        "npm" | "pnpm" | "yarn" | "bun" => Destinations {
            writes: Vec::new(),
            areas: option_values(rest, "", &PACKAGE_LOCATIONS),
            unknown: rest
                .iter()
                .flatten()
                .any(|w| matches!(w.as_str(), "-g" | "--global" | "global"))
                .then(|| format!("`{name}` with `-g` writes to the global install folder, outside the repository")),
            ..Destinations::default()
        },
        _ => return None,
    })
}
