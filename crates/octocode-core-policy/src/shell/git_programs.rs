//! Programs a git command line names: git runs the value of some settings as a shell command or loads programs and
//! configuration from where they point. Ports `shell/git-programs.ts` (`programSetting`, `gitVariable`).

use super::arithmetic::unquoted;
use super::forms::{Word, git_options_end, operands_of};
use super::tables::TABLES;

/// Why the assignment `text` (`NAME=value`) makes git run a program the line names, or `None`.
pub(crate) fn program_setting(text: &str) -> Option<String> {
    let name_end = text
        .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .unwrap_or(text.len());
    let name = &text[..name_end];
    let first = name.chars().next()?;
    if !(first.is_ascii_alphabetic() || first == '_') {
        return None;
    }
    let rest = text[name_end..]
        .strip_prefix('+')
        .unwrap_or(&text[name_end..]);
    let quoted = rest.strip_prefix('=')?;
    let value = unquoted(quoted);
    let because = format!(
        "`{name}=…` makes git run a program, load configuration or use other state the guard cannot judge"
    );
    if TABLES.git_program_variables.contains(name) {
        return if value
            .as_deref()
            .is_some_and(|v| TABLES.git_harmless_programs.contains(v))
        {
            None
        } else {
            Some(because)
        };
    }
    if TABLES.git_location_variables.contains(name) {
        return Some(because);
    }
    if TABLES.git_config_files.contains(name) {
        return if value.as_deref() == Some("/dev/null") {
            None
        } else {
            Some(because)
        };
    }
    (name.starts_with("GIT_CONFIG") && name != "GIT_CONFIG_NOSYSTEM").then_some(because)
}

/// Whether `program_setting` owns the variable `name`.
pub(crate) fn git_variable(name: &str) -> bool {
    name.starts_with("GIT_")
        || TABLES.git_program_variables.contains(name)
        || TABLES.git_location_variables.contains(name)
        || TABLES.git_config_files.contains(name)
}

/// Why the `-c` (or clone `--config`) setting `setting` may run a program; `None` for a data key or a harmless program.
fn config_setting(setting: Option<&str>) -> Option<String> {
    let Some(setting) = setting else {
        return Some(
            "`git -c` is given a setting the line does not spell out, which can make git run a program"
                .to_owned(),
        );
    };
    let (key, value) = match setting.split_once('=') {
        Some((key, value)) => (key.to_lowercase(), value),
        None => (setting.to_lowercase(), "true"),
    };
    let parts: Vec<&str> = key.split('.').collect();
    let first = parts.first().copied().unwrap_or("");
    let short = format!("{first}.{}", parts.last().copied().unwrap_or(""));
    if TABLES.git_data_sections.contains(first)
        || (parts.len() == 2 && TABLES.git_data_keys.contains(key.as_str()))
    {
        return None;
    }
    if (TABLES.git_program_keys.contains(short.as_str()) || first == "pager")
        && TABLES.git_harmless_programs.contains(value)
    {
        return None;
    }
    Some(format!(
        "`git -c {key}` sets configuration that can make git run a program; only data settings (`color.*`, `user.name`, `core.pager=cat`) run while a peer holds a reservation"
    ))
}

/// A long option by any abbreviation git's parse-options accepts (`--upload` for `--upload-pack`, `--ex=x`).
fn long(word: Option<&str>, names: &[&str]) -> bool {
    let Some(flag) = word.and_then(|w| w.strip_prefix("--")) else {
        return false;
    };
    let flag = flag.split('=').next().unwrap_or("");
    !flag.is_empty() && names.iter().any(|name| name.starts_with(flag))
}

/// Subcommand options that name a program git runs: the long names (any abbreviation) and the short letter that ends a
/// cluster of flags (`clone -qu x`), as `^-[lsqvn]*[uc]` (clone) or `^-[a-zA-Z]*x` (rebase, difftool).
/// Where a short flag cluster's program value starts (`clone -qu x`), when the cluster ends in the program letter.
type ShortProgram = fn(&str) -> Option<usize>;

fn program_options(sub: &str) -> Option<(&'static [&'static str], Option<ShortProgram>)> {
    fn clone_short(word: &str) -> Option<usize> {
        let rest = word.strip_prefix('-')?;
        let skip = rest
            .find(|c: char| !"lsqvn".contains(c))
            .unwrap_or(rest.len());
        matches!(rest[skip..].chars().next(), Some('u' | 'c')).then_some(skip + 2)
    }
    fn x_short(word: &str) -> Option<usize> {
        let rest = word.strip_prefix('-')?;
        let letters = rest
            .find(|c: char| !c.is_ascii_alphabetic())
            .unwrap_or(rest.len());
        rest[..letters].rfind('x').map(|at| at + 2)
    }
    Some(match sub {
        "fetch" | "pull" => (&["upload-pack"], None),
        "ls-remote" => (&["upload-pack", "exec"], None),
        "clone" => (&["upload-pack", "template", "config"], Some(clone_short)),
        "push" => (&["receive-pack", "exec"], None),
        "archive" => (&["exec"], None),
        "rebase" => (&["exec"], Some(x_short)),
        "difftool" => (&["extcmd"], Some(x_short)),
        _ => return None,
    })
}

/// Why `git` given `args` (its words after the program; `None` for a word the line does not spell out; `raws`, their
/// source text) runs a program its command line names (`gitProgram`): a `-c` setting that may run one, `--config-env`,
/// `--exec-path=`, a computed word where git reads its own options, a subcommand option that names a program, a clone
/// `--config` setting, `submodule foreach` or `bisect run`.
pub(crate) fn git_program(args: &[Word], raws: &[String]) -> Option<String> {
    let end = git_options_end(args);
    let raw = |at: usize| raws.get(at).map(String::as_str);
    let mut at = 0;
    while at < end {
        let word = args[at].as_deref().unwrap_or("");
        if word == "-c" {
            at += 1;
            if let Some(because) = config_setting(args.get(at).and_then(|w| w.as_deref())) {
                return Some(because);
            }
        } else if word == "--config-env" || word.starts_with("--config-env=") {
            return Some("`git --config-env` sets configuration from the environment, which can make git run a program".to_owned());
        } else if word.starts_with("--exec-path=") {
            return Some(
                "`git --exec-path=` makes git run a program from a directory the line names"
                    .to_owned(),
            );
        } else if TABLES.git_option_values.contains(word) {
            let next_raw = raw(at + 1).unwrap_or("$");
            if args.get(at + 1).is_none_or(Option::is_none) && next_raw.contains(['$', '`']) {
                let quoted = next_raw.len() >= 2
                    && next_raw.starts_with('"')
                    && next_raw.ends_with('"')
                    && !next_raw[1..next_raw.len() - 1].contains('"');
                if !quoted {
                    return Some(format!(
                        "`git {word} {}` may expand to more options, which can make git run a program",
                        raw(at + 1).unwrap_or("")
                    ));
                }
            }
            at += 1;
        }
        at += 1;
    }
    if end < args.len() && args[end].is_none() {
        return Some(format!(
            "`git {}` is a word the line does not spell out where git reads its options, which can make git run a program",
            raw(end).unwrap_or("")
        ));
    }
    let sub = args.get(end).cloned().flatten();
    let rest = args.get(end + 1..).unwrap_or(&[]);
    let options = match rest.iter().position(|w| w.as_deref() == Some("--")) {
        Some(stop) => &rest[..stop],
        None => rest,
    };
    if let Some((names, short)) = sub.as_deref().and_then(program_options) {
        let sub = sub.as_deref().unwrap_or("");
        let mut at = 0;
        while at < options.len() {
            let word = options[at].as_deref();
            let is_long = long(word, names);
            let cluster = match (is_long, word, short) {
                (false, Some(word), Some(short)) => short(word),
                _ => None,
            };
            let Some(word) = word.filter(|_| is_long || cluster.is_some()) else {
                at += 1;
                continue;
            };
            let config = sub == "clone"
                && if is_long {
                    long(Some(word), &["config"]) && !long(Some(word), &["upload-pack", "template"])
                } else {
                    cluster.is_some_and(|end| word[..end].ends_with('c'))
                };
            if !config {
                return Some(format!(
                    "`git {sub} {}` runs a program the line names",
                    word.split('=').next().unwrap_or("")
                ));
            }
            let attached = if is_long {
                word.split_once('=').map(|(_, value)| value.to_owned())
            } else {
                cluster
                    .map(|end| word[end..].to_owned())
                    .filter(|value| !value.is_empty())
            };
            let setting = match attached {
                Some(value) => Some(value),
                None => {
                    at += 1;
                    options.get(at).cloned().flatten()
                }
            };
            if let Some(because) = config_setting(setting.as_deref()) {
                return Some(because);
            }
            at += 1;
        }
    }
    let operands = operands_of(options);
    let first = operands.first().cloned().flatten();
    match (sub.as_deref(), first.as_deref()) {
        (Some(sub @ "submodule"), Some(op @ "foreach"))
        | (Some(sub @ "bisect"), Some(op @ "run")) => {
            Some(format!("`git {sub} {op}` runs a program the line names"))
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lits(words: &[&str]) -> (Vec<Word>, Vec<String>) {
        (
            words.iter().map(|w| Some((*w).to_owned())).collect(),
            words.iter().map(|w| (*w).to_owned()).collect(),
        )
    }

    fn runs(words: &[&str]) -> Option<String> {
        let (args, raws) = lits(words);
        git_program(&args, &raws)
    }

    #[test]
    fn git_options_and_subcommand_options_that_run_a_program() {
        assert!(runs(&["-c", "core.pager=cat", "log"]).is_none());
        assert!(runs(&["-c", "color.ui=always", "log"]).is_none());
        assert!(runs(&["-c", "core.pager=less -R", "log"]).is_some());
        assert!(runs(&["-c", "alias.x=!sh", "x"]).is_some());
        assert!(runs(&["--config-env=core.pager=X", "log"]).is_some());
        assert!(runs(&["--exec-path=/tmp", "log"]).is_some());
        assert!(runs(&["fetch", "--upload=x", "origin"]).is_some());
        assert!(runs(&["fetch", "-u", "origin"]).is_none());
        assert!(runs(&["clone", "-qu", "x", "repo"]).is_some());
        assert!(runs(&["clone", "-c", "user.name=x", "repo"]).is_none());
        assert!(runs(&["clone", "--config=core.sshCommand=x", "repo"]).is_some());
        assert!(runs(&["rebase", "-ix", "make"]).is_some());
        assert!(runs(&["submodule", "foreach", "x"]).is_some());
        assert!(runs(&["bisect", "run", "x"]).is_some());
        assert!(runs(&["log", "--oneline"]).is_none());
        let args = vec![Some("-C".to_owned()), None, Some("log".to_owned())];
        let raws = vec!["-C".to_owned(), "$D".to_owned(), "log".to_owned()];
        assert!(git_program(&args, &raws).is_some());
        let raws = vec!["-C".to_owned(), "\"$D\"".to_owned(), "log".to_owned()];
        assert!(git_program(&args, &raws).is_none());
        assert!(git_program(&[None], &["$X".to_owned()]).is_some());
    }

    #[test]
    fn a_pager_that_prints_is_harmless_and_one_that_runs_code_is_not() {
        assert!(program_setting("GIT_PAGER=cat").is_none());
        assert!(program_setting("GIT_PAGER='sh -c x'").is_some());
        assert!(program_setting("GIT_DIR=/x").is_some());
        assert!(program_setting("FOO=1").is_none());
        assert!(program_setting("GIT_CONFIG_GLOBAL=/dev/null").is_none());
    }
}
