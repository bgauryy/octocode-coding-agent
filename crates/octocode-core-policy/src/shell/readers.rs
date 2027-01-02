//! Whether a command line only reads. Ports `shell/read-only.ts` (`readOnlyCommand`, `plainReader`, `readerStage`,
//! `readerWritingOptions`, `inputMayWrite`, `computedOption`): the quick lexical reading and the bash parse must agree,
//! and a line the parse cannot read fully is not read-only.

use super::arithmetic::{hidden_arithmetic, hidden_variable_test};
use super::environment::program_swap;
use super::forms::{RunInput, Word, awk_words, git_input_index_only, run_input};
use super::git_programs::program_setting;
use super::tables::TABLES;
use super::words::{js_space, mask, split_separators, unhide, words, wrapped_command};
use crate::static_regex;
use regex::Regex;
use std::sync::LazyLock;

/// An option test: short letters anywhere in a cluster, long names by any abbreviation, exact options.
#[derive(Clone, Default)]
pub(crate) struct OptionTest {
    shorts: String,
    longs: Vec<&'static str>,
    exacts: Vec<&'static str>,
}

impl OptionTest {
    fn short(letters: &str) -> Self {
        Self {
            shorts: letters.to_owned(),
            ..Self::default()
        }
    }
    fn long(names: &[&'static str]) -> Self {
        Self {
            longs: names.to_vec(),
            ..Self::default()
        }
    }
    fn exact(options: &[&'static str]) -> Self {
        Self {
            exacts: options.to_vec(),
            ..Self::default()
        }
    }
    fn any_of(mut self, other: &Self) -> Self {
        self.shorts.push_str(&other.shorts);
        self.longs.extend(other.longs.iter().copied());
        self.exacts.extend(other.exacts.iter().copied());
        self
    }

    pub(crate) fn matches(&self, option: &str) -> bool {
        if self.exacts.contains(&option) {
            return true;
        }
        if let Some(body) = option.strip_prefix("--") {
            let flag = body.split('=').next().unwrap_or("");
            return !flag.is_empty() && self.longs.iter().any(|name| name.starts_with(flag));
        }
        // `^-[a-zA-Z0-9]*[letters]`: a letter of the cluster is among the short options.
        if self.shorts.is_empty() || !option.starts_with('-') {
            return false;
        }
        for c in option[1..].chars() {
            if !c.is_ascii_alphanumeric() {
                return false;
            }
            if self.shorts.contains(c) {
                return true;
            }
        }
        false
    }
}

fn git_writing() -> OptionTest {
    OptionTest::long(&["output", "ext-diff", "textconv", "open-files-in-pager"])
}

/// The writing-option test of the reader `name`, a git reader's by its subcommand (`options[0]`).
pub(crate) fn writing_test(name: &str, options: &[Word]) -> Option<OptionTest> {
    if name == "git" {
        return Some(match options.first().and_then(|o| o.as_deref()) {
            Some("grep") => OptionTest::short("O").any_of(&git_writing()),
            Some("cat-file") => git_writing().any_of(&OptionTest::long(&["filters"])),
            _ => git_writing(),
        });
    }
    match name {
        "find" => Some(OptionTest::exact(&[
            "-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf",
            "-fls",
        ])),
        "sort" => {
            Some(OptionTest::short("o").any_of(&OptionTest::long(&["output", "compress-program"])))
        }
        "rg" => Some(OptionTest::long(&["pre", "hostname-bin"])),
        "tree" => Some(OptionTest::short("o")),
        "file" => Some(OptionTest::short("C").any_of(&OptionTest::long(&["compile"]))),
        "date" => Some(OptionTest::short("s").any_of(&OptionTest::long(&["set"]))),
        _ => None,
    }
}

fn has_writing_table(name: &str) -> bool {
    matches!(name, "find" | "sort" | "rg" | "tree" | "file" | "date")
}

const UNIQ_VALUED: [&str; 6] = [
    "-f",
    "-s",
    "-w",
    "--skip-fields",
    "--skip-chars",
    "--check-chars",
];

/// `uniq` writes its result to a second operand.
fn writes_operand(options: &[String]) -> bool {
    let mut operands = 0;
    let mut at = 0;
    while at < options.len() {
        let option = &options[at];
        if UNIQ_VALUED.contains(&option.as_str()) {
            at += 1;
        } else if !option.starts_with('-') || option == "-" {
            operands += 1;
        }
        at += 1;
    }
    operands > 1
}

fn known(words: &[Word]) -> Vec<String> {
    words.iter().flatten().cloned().collect()
}

/// The options of the reader `name` that write a file or run another program; `uniq`'s output operand is `uniq OUTPUT`.
pub(crate) fn reader_writing_options(name: &str, options: &[String]) -> Vec<String> {
    if name == "git"
        && !options
            .first()
            .is_some_and(|o| TABLES.git_readers.contains(o))
    {
        return Vec::new();
    }
    let words: Vec<Word> = options.iter().cloned().map(Some).collect();
    let test = writing_test(name, &words);
    let mut found: Vec<String> = options
        .iter()
        .filter(|option| test.as_ref().is_some_and(|t| t.matches(option)))
        .cloned()
        .collect();
    if name == "uniq" && writes_operand(options) {
        found.push("uniq OUTPUT".to_owned());
    }
    found
}

/// Whether words read at run time by an input runner can make `name` write.
pub(crate) fn input_may_write(name: &str, args: &[Word], input: &RunInput) -> bool {
    if TABLES.readers.contains(name) {
        return has_writing_table(name) || name == "uniq";
    }
    if name == "git" {
        return !git_input_index_only(args, input);
    }
    TABLES.word_writers.contains(name) || awk_words(name, args).is_some()
}

fn value_options(name: &str) -> &'static [&'static str] {
    match name {
        "find" => &[
            "-name",
            "-iname",
            "-path",
            "-ipath",
            "-wholename",
            "-iwholename",
            "-regex",
            "-iregex",
            "-lname",
            "-ilname",
            "-type",
            "-newer",
            "-user",
            "-group",
            "-perm",
            "-size",
            "-mtime",
            "-mmin",
            "-maxdepth",
            "-mindepth",
        ],
        "rg" => &[
            "-e",
            "--regexp",
            "-g",
            "--glob",
            "--iglob",
            "-t",
            "--type",
            "-T",
            "--type-not",
            "-r",
            "--replace",
        ],
        "sort" => &["-k", "--key", "-t", "--field-separator"],
        "date" => &["-d", "--date", "-r", "--reference"],
        "tree" => &["-L", "-P", "-I"],
        "git" => &[
            "--since",
            "--until",
            "--after",
            "--before",
            "--author",
            "--committer",
            "--grep",
            "-n",
        ],
        _ => &[],
    }
}

static DOUBLE_QUOTED: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r#"(?s)^"(?:[^"\\]|\\.)*"$"#));
static PRINTS_A_REVISION: LazyLock<Regex> = LazyLock::new(|| {
    static_regex(r#"^"?\$\(git (?:merge-base(?: --[a-z-]+)*(?: [A-Za-z0-9_@~^/.:-]+)+|rev-parse(?: --(?:short|verify|abbrev-ref))*(?: [A-Za-z0-9_@~^/.:][A-Za-z0-9_@~^/.:-]*)+)\)(?:\.\.\.?[A-Za-z0-9_@~^/.-]+)?"?$"#)
});
static LITERAL_START: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r#"^(?:""|'')*["']?[A-Za-z0-9_./]"#));
static NAMED_LONG: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"^--[A-Za-z0-9][A-Za-z0-9_-]*="));

/// Whether `raw`, a word's source text, has a `$` or backtick outside quotes.
pub(crate) fn splits(raw: &str) -> bool {
    let mut quote: Option<char> = None;
    let chars: Vec<char> = raw.chars().collect();
    let mut at = 0;
    while at < chars.len() {
        let c = chars[at];
        if c == '\\' && quote != Some('\'') {
            at += 1;
        } else if let Some(q) = quote {
            if c == q {
                quote = None;
            }
        } else if c == '\'' || c == '"' {
            quote = Some(c);
        } else if c == '$' || c == '`' {
            return true;
        }
        at += 1;
    }
    false
}

fn cannot_be_option(raw: &str, previous: Option<&str>, values: &[&str], test: &OptionTest) -> bool {
    if PRINTS_A_REVISION.is_match(raw) {
        return true;
    }
    if splits(raw) {
        return false;
    }
    if LITERAL_START.is_match(raw) {
        return true;
    }
    if previous.is_some_and(|p| values.contains(&p)) && DOUBLE_QUOTED.is_match(raw) {
        return true;
    }
    NAMED_LONG
        .find(raw)
        .is_some_and(|named| !test.matches(named.as_str()))
}

/// The first word `name` is given before `--` that the line does not spell out and that may become a writing option at
/// run time, or `uniq`'s output operand; `None` when there is none.
pub(crate) fn computed_option(
    name: &str,
    args: &[Word],
    raws: Option<&[String]>,
) -> Option<String> {
    if name == "git"
        && !args
            .first()
            .and_then(|a| a.as_deref())
            .is_some_and(|a| TABLES.git_readers.contains(a))
    {
        return None;
    }
    let test = writing_test(name, args);
    if name != "uniq" && test.is_none() {
        return None;
    }
    let end = if name == "find" || name == "uniq" {
        None
    } else {
        args.iter().position(|a| a.as_deref() == Some("--"))
    };
    let values = value_options(name);
    let mut taker: Option<String> = None;
    let mut at = 0;
    while at < args.len() && end.is_none_or(|e| at < e) {
        let previous = taker.take();
        let word = &args[at];
        taker = match word {
            Some(w) if previous.is_none() && values.contains(&w.as_str()) => Some(w.clone()),
            _ => None,
        };
        if word.is_some() {
            at += 1;
            continue;
        }
        let raw = raws.and_then(|r| r.get(at));
        if let (Some(raw), Some(test)) = (raw, test.as_ref())
            && cannot_be_option(raw, previous.as_deref(), values, test)
        {
            at += 1;
            continue;
        }
        return Some(raw.cloned().unwrap_or_else(|| "a computed word".to_owned()));
    }
    None
}

/// Whether one simple command only reads.
pub(crate) fn reads(tokens: &[Word], input: Option<&RunInput>, raws: Option<&[String]>) -> bool {
    let Some(Some(name)) = tokens.first() else {
        return false;
    };
    if name.contains('/') {
        return false;
    }
    let options = &tokens[1..];
    if let Some(input) = input
        && (input.program_from_input || input_may_write(name, options, input))
    {
        return false;
    }
    if !TABLES.readers.contains(name.as_str()) && name != "git" {
        return false;
    }
    if name == "git"
        && !options
            .first()
            .and_then(|o| o.as_deref())
            .is_some_and(|o| TABLES.git_readers.contains(o))
    {
        return false;
    }
    if computed_option(name, options, raws.map(|r| r.get(1..).unwrap_or(&[]))).is_some() {
        return false;
    }
    let test = writing_test(name, options);
    let all = known(options);
    if all
        .iter()
        .any(|o| test.as_ref().is_some_and(|t| t.matches(o)))
    {
        return false;
    }
    name != "uniq" || !writes_operand(&all)
}

static HARMLESS_REDIRECT: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"(?:&|[0-9]*)>>?\s*(?:&[0-9]+|/dev/null)(\s|$)"));

fn split_words(text: &str) -> Vec<String> {
    text.split(js_space)
        .filter(|t| !t.is_empty())
        .map(str::to_owned)
        .collect()
}

/// The quick lexical reading: the command split at its operators, each part's words past wrappers.
fn masked_read_only(command: &str) -> bool {
    let mut bodies = Vec::new();
    let masked = mask(command, &mut bodies);
    let cleaned = HARMLESS_REDIRECT.replace_all(&masked, " ${1}").into_owned();
    let parts = split_separators(&cleaned);
    let mut commands = 0;
    for at in (0..parts.len()).step_by(2) {
        let segment = &parts[at];
        if segment.contains('>') {
            return false;
        }
        let tokens: Vec<Word> = words(segment, true)
            .iter()
            .map(|t| Some(unhide(t)))
            .collect();
        let all: Vec<Word> = split_words(segment.trim())
            .iter()
            .map(|t| Some(unhide(t)))
            .collect();
        let prefix = all.len().saturating_sub(tokens.len());
        if all[..prefix]
            .iter()
            .flatten()
            .any(|w| program_setting(w).is_some())
        {
            return false;
        }
        let input = run_input(&all, 0, all.len() - tokens.len());
        if tokens.is_empty() {
            if input.as_ref().is_some_and(|i| i.program_from_input) {
                return false;
            }
            continue;
        }
        commands += 1;
        if !reads(&tokens, input.as_ref(), None) {
            return false;
        }
    }
    commands > 0
}

/// The bash parse's reading: complete, no write target, and every simple command a reader.
fn parsed_read_only_with_tree(command: &str, tree: Option<&tree_sitter::Tree>) -> bool {
    let Some(tree) = tree else {
        return false;
    };
    let syntax = super::syntax::parse_syntax_with_tree(command, Some(tree));
    if syntax.incomplete
        || syntax
            .targets
            .iter()
            .any(|t| t.kind == super::syntax::Kind::Write)
    {
        return false;
    }
    let ast = super::ast::Ast { src: command };
    let root = tree.root_node();
    if program_swap(ast, root, true).is_some()
        || hidden_arithmetic(ast, root).is_some()
        || hidden_variable_test(ast, root).is_some()
    {
        return false;
    }
    syntax.commands.iter().all(|part| {
        let literals: Vec<Word> = part.tokens.iter().map(|t| t.literal.clone()).collect();
        let Some(at) = wrapped_command(&literals, 0) else {
            return false;
        };
        let input = run_input(&literals, 0, at);
        let raws: Vec<String> = part.tokens.iter().skip(at).map(|t| t.raw.clone()).collect();
        if at >= literals.len() {
            return !input.as_ref().is_some_and(|i| i.program_from_input);
        }
        reads(&literals[at..], input.as_ref(), Some(&raws))
    })
}

static POWERSHELL_ONLY: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r#"`|<#|#>|@['"]|--%"#));

#[cfg(test)]
pub(crate) fn touch_static_regexes() {
    let _ = (
        &*DOUBLE_QUOTED,
        &*PRINTS_A_REVISION,
        &*LITERAL_START,
        &*NAMED_LONG,
        &*HARMLESS_REDIRECT,
        &*POWERSHELL_ONLY,
    );
}

/// Whether every command `command` runs only reads: the quick reading and the bash parse must agree.
pub(crate) fn read_only_command(command: &str, powershell: bool) -> bool {
    if powershell && POWERSHELL_ONLY.is_match(command) {
        return false;
    }
    if !masked_read_only(command) {
        return false;
    }
    let tree = super::ast::parse_tree(command);
    parsed_read_only_with_tree(command, tree.as_ref())
}

/// [`read_only_command`] reusing an already-parsed `tree` for `command`.
pub(crate) fn read_only_command_with_tree(
    command: &str,
    powershell: bool,
    tree: Option<&tree_sitter::Tree>,
) -> bool {
    if powershell && POWERSHELL_ONLY.is_match(command) {
        return false;
    }
    masked_read_only(command) && parsed_read_only_with_tree(command, tree)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn readers_read_and_writers_do_not() {
        assert!(read_only_command(
            "ls -la && git log --oneline | head",
            false
        ));
        assert!(read_only_command("rg foo src > /dev/null", false));
        assert!(!read_only_command("rm -rf x", false));
        assert!(!read_only_command("echo hi > out.txt", false));
        assert!(!read_only_command("sort -o out in", false));
        assert!(!read_only_command("find . -delete", false));
        assert!(!read_only_command("git branch -D x", false));
        assert!(!read_only_command("$CMD list.txt", false));
        assert!(!read_only_command("PATH=/tmp/x cat f", false));
        assert!(!read_only_command("bash -c 'ls'", false));
    }
}
