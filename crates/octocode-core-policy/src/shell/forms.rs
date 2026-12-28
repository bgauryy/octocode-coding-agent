//! Word helpers and the forms of the programs the mutation reading judges: which change their operands, destination,
//! the tree or config. Ports `shell/program-forms.ts`, `shell/input-runners.ts` and `shell/inline-interpreter.ts`; the
//! lists come from `tables.rs`.

use super::tables::TABLES;
use super::words::{base, is_wrapper};
use crate::static_regex;
use regex::Regex;
use std::sync::LazyLock;

/// A word of a command line; `None` for one the parse cannot spell out (an expansion).
pub(crate) type Word = Option<String>;

pub(crate) fn has(words: &[Word], wanted: &str) -> bool {
    words.iter().any(|w| w.as_deref() == Some(wanted))
}

pub(crate) fn starts(word: &Word, prefix: &str) -> bool {
    word.as_deref().is_some_and(|w| w.starts_with(prefix))
}

/// The words that are not options (a `--` ends them); an unresolved word stays `None`.
pub(crate) fn operands_of(words: &[Word]) -> Vec<Word> {
    let mut operands = Vec::new();
    let mut options = true;
    for word in words {
        if options && word.as_deref() == Some("--") {
            options = false;
        } else if !options || word.as_deref().is_none_or(|w| !w.starts_with('-')) {
            operands.push(word.clone());
        }
    }
    operands
}

/// A shell's option cluster whose last letter takes the next word: `-o pipefail`, `-euo pipefail`, `+O extglob`.
static OPTION_NAME_FOLLOWS: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"^[-+][a-zA-Z]*[oO]$"));

/// Whether the word after `word` is the value of a shell's own option, not its script.
pub(crate) fn takes_option_name(word: &str) -> bool {
    OPTION_NAME_FOLLOWS.is_match(word)
}

static SCRIPT_FLAG: LazyLock<Regex> = LazyLock::new(|| static_regex(r"^-[a-zA-Z]*c$"));

/// The script after `-c` (also `-lc`, `-ec`), when it is a plain literal.
pub(crate) fn script_of(words: &[Word]) -> Option<Word> {
    let flag = words
        .iter()
        .position(|w| w.as_deref().is_some_and(|w| SCRIPT_FLAG.is_match(w)))?;
    Some(words.get(flag + 1).cloned().flatten())
}

/// Where git's global options end among its words.
pub(crate) fn git_options_end(rest: &[Word]) -> usize {
    let mut at = 0;
    while at < rest.len()
        && rest[at]
            .as_deref()
            .is_some_and(|w| w.starts_with('-') && w != "--")
    {
        at += if rest[at]
            .as_deref()
            .is_some_and(|w| TABLES.git_option_values.contains(w))
        {
            2
        } else {
            1
        };
    }
    at
}

/// The subcommand and its arguments after git's global options.
pub(crate) fn git_command(rest: &[Word]) -> (Word, Vec<Word>) {
    let end = git_options_end(rest).min(rest.len());
    let mut operands = operands_of(&rest[end..]);
    if operands.is_empty() {
        return (None, Vec::new());
    }
    let sub = operands.remove(0);
    (sub, operands)
}

static GIT_CONFIG_READS: LazyLock<Regex> = LazyLock::new(|| {
    static_regex(
        r"^(?:-l|--list|--get(?:-all|-regexp|-urlmatch|-color(?:bool)?)?|--show-(?:origin|scope)|--name-only|--type=.*|-z|--null)$",
    )
});
static GIT_CONFIG_WRITE_FLAGS: LazyLock<Regex> = LazyLock::new(|| {
    static_regex(
        r"^(?:--(?:unset|unset-all|add|replace-all|edit|remove-section|rename-section)|-e)$",
    )
});

fn re_matches(re: &LazyLock<Regex>, word: &Word) -> bool {
    word.as_deref().is_some_and(|w| re.is_match(w))
}

/// Whether `git config` writes: any form but a read flag or a single key.
pub(crate) fn changes_git_config(rest: &[Word], after: &[Word]) -> bool {
    let sub_at = rest.iter().position(|w| w.as_deref() == Some("config"));
    let words = sub_at.map_or(rest, |at| &rest[at + 1..]);
    let flags: Vec<&Word> = words.iter().filter(|w| starts(w, "-")).collect();
    if flags.iter().any(|f| re_matches(&GIT_CONFIG_READS, f)) {
        return false;
    }
    if flags.iter().any(|f| re_matches(&GIT_CONFIG_WRITE_FLAGS, f)) {
        return true;
    }
    after.len() >= 2 || after.iter().any(Option::is_none)
}

/// The files a program given a script (`perl -i`) rewrites: its operands, without the script.
pub(crate) fn scripted_files(words: &[Word], script_option: &Regex) -> Vec<Word> {
    let mut files = Vec::new();
    let mut scripted = false;
    let mut at = 0;
    while at < words.len() {
        let word = &words[at];
        if word.as_deref().is_some_and(|w| script_option.is_match(w)) {
            scripted = true;
            at += 2;
            continue;
        }
        if word.as_deref().is_none_or(|w| !w.starts_with('-')) {
            files.push(word.clone());
        }
        at += 1;
    }
    if scripted {
        files
    } else {
        files.into_iter().skip(1).collect()
    }
}

static AWK_NAME: LazyLock<Regex> = LazyLock::new(|| static_regex(r"awk$|^g?awk-[0-9.]+$|^mawk-"));

/// The words of an awk call, or `None` when `name` runs no awk.
pub(crate) fn awk_words<'a>(name: &str, rest: &'a [Word]) -> Option<&'a [Word]> {
    let is_awk = |word: &str| AWK_NAME.is_match(word);
    if is_awk(name) {
        return Some(rest);
    }
    (matches!(name, "busybox" | "toybox")
        && rest.first().and_then(|w| w.as_deref()).is_some_and(is_awk))
    .then(|| &rest[1..])
}

/// Programs that run the rest of the line with words read at run time.
const INPUT_RUNNERS: [&str; 2] = ["xargs", "parallel"];

/// The input runner in front of a command.
#[derive(Clone, Debug)]
pub(crate) struct RunInput {
    pub(crate) runner: String,
    pub(crate) program_from_input: bool,
    pub(crate) replaces: Vec<String>,
}

fn replace_strings(literals: &[Word], from: usize, to: usize) -> Vec<String> {
    let mut found = Vec::new();
    let mut at = from;
    while at < to {
        let word = literals.get(at).cloned().flatten().unwrap_or_default();
        if word == "--replace" {
            found.push("{}".to_owned());
        } else if let Some(value) = word.strip_prefix("--replace=") {
            found.push(value.to_owned());
        } else if word.starts_with('-') && !word.starts_with("--") && word.len() > 1 {
            // A short cluster: `I`/`J` take the rest or the next word, `i` the rest or `{}`.
            let body = &word[1..];
            if let Some(index) = body.find(['I', 'J', 'i']) {
                let letter = &body[index..=index];
                let rest = &body[index + 1..];
                if !rest.is_empty() {
                    found.push(rest.to_owned());
                } else if letter == "i" {
                    found.push("{}".to_owned());
                } else {
                    at += 1;
                    found.push(literals.get(at).cloned().flatten().unwrap_or_default());
                }
            }
        }
        at += 1;
    }
    found.into_iter().filter(|s| !s.is_empty()).collect()
}

fn parallel_source(word: &str) -> bool {
    let colons = word.chars().take_while(|c| *c == ':').count();
    let rest = &word[colons..];
    (colons == 3 || colons == 4) && (rest.is_empty() || rest == "+")
}

fn parallel_replace(word: &str) -> bool {
    // `\{[^{}]*\}`
    let chars: Vec<char> = word.chars().collect();
    chars.iter().enumerate().any(|(at, c)| {
        *c == '{' && {
            let mut end = at + 1;
            while end < chars.len() && chars[end] != '{' && chars[end] != '}' {
                end += 1;
            }
            chars.get(end) == Some(&'}')
        }
    })
}

fn holds_input(input: &RunInput, word: &Word) -> bool {
    let Some(word) = word else {
        return false;
    };
    input
        .replaces
        .iter()
        .any(|replace| word.contains(replace.as_str()))
        || (input.runner == "parallel" && parallel_replace(word))
}

/// The input runner among the words of a wrapper line from `start` up to its command at `real`.
pub(crate) fn run_input(literals: &[Word], start: usize, real: usize) -> Option<RunInput> {
    let end = real.min(literals.len());
    let mut at: Option<usize> = None;
    for (index, word) in literals.iter().enumerate().take(end).skip(start) {
        if INPUT_RUNNERS.contains(&base(word.as_deref().unwrap_or(""))) {
            at = Some(index);
        }
    }
    let at = at?;
    let runner = base(literals[at].as_deref().unwrap_or("")).to_owned();
    let replaces = replace_strings(literals, at + 1, end);
    if real >= literals.len() {
        let wrapped = literals[at + 1..end]
            .iter()
            .any(|w| is_wrapper(w.as_deref().unwrap_or("")));
        return Some(RunInput {
            program_from_input: runner == "parallel" || wrapped,
            runner,
            replaces,
        });
    }
    let Some(program) = literals[real].clone() else {
        return Some(RunInput {
            runner,
            program_from_input: true,
            replaces,
        });
    };
    let mut input = RunInput {
        runner: runner.clone(),
        program_from_input: false,
        replaces,
    };
    input.program_from_input = holds_input(&input, &Some(program.clone()))
        || (runner == "parallel" && parallel_source(&program));
    Some(input)
}

/// Whether `git` with `args` stays within its index whatever words input adds.
pub(crate) fn git_input_index_only(args: &[Word], input: &RunInput) -> bool {
    let sub = git_options_end(args);
    let Some(Some(name)) = args.get(sub) else {
        return false;
    };
    if args[..=sub].iter().any(|w| holds_input(input, w)) {
        return false;
    }
    if matches!(name.as_str(), "add" | "ls-files" | "check-ignore") {
        return true;
    }
    let end = args
        .iter()
        .skip(sub + 1)
        .position(|w| w.as_deref() == Some("--"))
        .map(|p| p + sub + 1);
    let Some(end) = end else {
        return false;
    };
    let options = &args[sub + 1..end];
    name == "rm" && has(options, "--cached") && !options.iter().any(|w| holds_input(input, w))
}

static PYTHON_CODE_FLAG: LazyLock<Regex> = LazyLock::new(|| static_regex(r"^-[a-zA-Z]*c$"));
static PERL_CODE_FLAG: LazyLock<Regex> = LazyLock::new(|| static_regex(r"^-[a-zA-Z]*[eE]$"));
static RUBY_CODE_FLAG: LazyLock<Regex> = LazyLock::new(|| static_regex(r"^-[a-zA-Z]*e$"));
static NODE_CODE_FLAG: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"^(?:-[pe]{1,2}|--eval|--print)$"));

#[cfg(test)]
pub(crate) fn touch_static_regexes() {
    let _ = (
        &*SCRIPT_FLAG,
        &*OPTION_NAME_FOLLOWS,
        &*GIT_CONFIG_READS,
        &*GIT_CONFIG_WRITE_FLAGS,
        &*AWK_NAME,
        &*PYTHON_CODE_FLAG,
        &*PERL_CODE_FLAG,
        &*RUBY_CODE_FLAG,
        &*NODE_CODE_FLAG,
    );
}

/// Interpreters whose code can come from the command line or standard input, by the flag that takes it.
fn code_flag(family: &str, word: &str) -> bool {
    match family {
        "python" => PYTHON_CODE_FLAG.is_match(word),
        "perl" => PERL_CODE_FLAG.is_match(word),
        "ruby" => RUBY_CODE_FLAG.is_match(word),
        "node" | "nodejs" => NODE_CODE_FLAG.is_match(word),
        "deno" => word == "eval",
        "php" => word == "-r",
        "lua" => word == "-e",
        _ => false,
    }
}

fn family(name: &str) -> &str {
    let stripped = name
        .strip_prefix("python")
        .or_else(|| name.strip_prefix("pypy"));
    match stripped {
        Some(rest) if rest.chars().all(|c| c.is_ascii_digit() || c == '.') => "python",
        _ => name,
    }
}

/// Whether `name rest` runs code the line carries: a `-c`/`-e` script, or no script file.
pub(crate) fn inline_interpreter(name: &str, rest: &[Word]) -> bool {
    let family = family(name);
    if !matches!(
        family,
        "python" | "perl" | "ruby" | "node" | "nodejs" | "deno" | "php" | "lua"
    ) {
        return false;
    }
    if rest.iter().flatten().any(|w| code_flag(family, w)) {
        return true;
    }
    if rest.iter().flatten().any(|w| {
        matches!(
            w.as_str(),
            "-V" | "-v" | "-h" | "--version" | "--help" | "-m" | "-M"
        )
    }) {
        return false;
    }
    operands_of(rest).is_empty()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn w(words: &[&str]) -> Vec<Word> {
        words.iter().map(|w| Some((*w).to_owned())).collect()
    }

    #[test]
    fn git_options_end_at_the_subcommand() {
        assert_eq!(git_options_end(&w(&["-C", "d", "--no-pager", "log"])), 3);
        let (sub, after) = git_command(&w(&["-c", "k=v", "checkout", "--", "f"]));
        assert_eq!(sub.as_deref(), Some("checkout"));
        assert_eq!(after, w(&["f"]));
    }

    #[test]
    fn an_interpreter_with_a_code_flag_or_no_script_runs_inline_code() {
        assert!(inline_interpreter("python3", &w(&["-c", "print(1)"])));
        assert!(inline_interpreter("node", &[]));
        assert!(!inline_interpreter("node", &w(&["build.js"])));
        assert!(!inline_interpreter("python3", &w(&["--version"])));
        assert!(!inline_interpreter("cat", &[]));
    }
}
