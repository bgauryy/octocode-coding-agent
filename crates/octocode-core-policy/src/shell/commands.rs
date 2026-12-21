//! Every simple command of a bash command line as a parse finds it, for a domain that may not decide on its own
//! (`shared/shell-commands.ts` is the contract; the team gate reads it). Commands inside groups, function bodies,
//! `if`/`while`/`for`/`case` bodies, subshells, `$( )`, backticks and process substitutions are all `command` nodes, so
//! one walk finds them. The code a command passes on is read too: the script of `bash -c`, `eval` and `trap`, and the
//! command after `find -exec`, each parsed again up to `MAX_NESTING` deep. Code that cannot be read comes back `opaque`.

use super::arithmetic::hidden_arithmetic;
use super::ast::{Ast, misread_herestring, parse_bash, static_word, translated_string};
use super::awk::awk_effect;
use super::environment::{env_lookup_swap, non_data_export, program_swap, setting_risk_as_written};
use super::forms::{RunInput, Word, awk_words, run_input};
use super::git_programs::git_program;
use super::loops::unroll_loops;
use super::readers::{computed_option, input_may_write, reads, splits};
use super::sed::{sed_in_place, sed_writes};
use super::tables::TABLES;
use super::variables::{LiteralVariables, literal_variables, resolved_word};
use super::words::{base, is_wrapper, split_string, wrapped_command};
use crate::static_regex;
use regex::Regex;
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;
use tree_sitter::Node;

const MAX_NESTING: usize = 4;
const MAX_COMMANDS: usize = 2048;
const FIND_EXEC: [&str; 4] = ["-exec", "-execdir", "-ok", "-okdir"];

static SHELL_CODE_FLAG: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"^-[a-zA-Z]*c[a-zA-Z]*$"));
static STDIN_SOURCE: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"^(?:-|/dev/stdin|/dev/fd/[0-9]+)$"));
/// A word that starts with a literal character (after quotes) cannot expand to an option: not `$x`, `*.ts`, `{a,b}`.
static STARTS_LITERAL: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r#"^(?:""|'')*["']?[A-Za-z0-9_./~]"#));
/// `$((…))` with no other expansion inside: its value is an integer, whatever the variables hold.
static ARITHMETIC: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"\$\(\([^()$`\\]*\)\)"));
static BACKTICKS: LazyLock<Regex> = LazyLock::new(|| static_regex(r"`([^`]*)`"));
static CONTINUATION: LazyLock<Regex> = LazyLock::new(|| static_regex(r"\\\r?\n"));

fn is(re: &LazyLock<Regex>, text: &str) -> bool {
    re.is_match(text)
}

#[cfg(test)]
pub(crate) fn touch_static_regexes() {
    let _ = (
        &*SHELL_CODE_FLAG,
        &*STDIN_SOURCE,
        &*STARTS_LITERAL,
        &*ARITHMETIC,
        &*BACKTICKS,
        &*CONTINUATION,
    );
}

/// Where a command's standard input comes from.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Stdin {
    Heredoc,
    Pipe,
    File,
}

fn is_false(value: &bool) -> bool {
    !value
}

/// One simple command (`ParsedCommand` in `shared/shell-commands.ts`).
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ParsedCommand {
    pub words: Vec<String>,
    pub literals: Vec<Option<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub program: Option<usize>,
    pub redirects: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stdin: Option<Stdin>,
    #[serde(skip_serializing_if = "is_false")]
    pub reads: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub opaque: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub opaque_because: Option<String>,
    #[serde(skip_serializing_if = "is_false")]
    pub swaps_program: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub hidden_arithmetic: bool,
}

/// The commands of a line and the function names it defines (`ParsedShell`).
#[derive(Clone, Debug, Default, Serialize)]
pub(crate) struct ParsedShell {
    pub commands: Vec<ParsedCommand>,
    pub functions: Vec<String>,
}

#[derive(Default)]
struct Collected {
    commands: Vec<ParsedCommand>,
    functions: Vec<String>,
    count: usize,
}

fn is_redirect(node: Node<'_>) -> bool {
    node.kind().ends_with("_redirect")
}

/// The words a redirection holds after its destination: the grammar reads `python3 >out -c x` as a redirect with three words.
fn trailing_words<'t>(ast: Ast<'_>, redirect: Node<'t>) -> Vec<Node<'t>> {
    if redirect.kind() != "file_redirect" && redirect.kind() != "herestring_redirect" {
        return Vec::new();
    }
    ast.named(redirect)
        .into_iter()
        .filter(|child| child.kind() != "file_descriptor" && child.kind() != "comment")
        .skip(1)
        .collect()
}

/// The digits-only word that directly abuts a redirection (`python3 0<f`) and so is its descriptor.
fn descriptor_word<'t>(ast: Ast<'_>, root: Node<'t>, redirect: Node<'t>) -> Option<Node<'t>> {
    if redirect.start_byte() == 0
        || ast
            .children(redirect)
            .iter()
            .any(|child| child.kind() == "file_descriptor")
    {
        return None;
    }
    let at = redirect.start_byte() - 1;
    let word = root.descendant_for_byte_range(at, at)?;
    let text = ast.text(word);
    if word.end_byte() != redirect.start_byte()
        || text.is_empty()
        || !text.chars().all(|c| c.is_ascii_digit())
    {
        return None;
    }
    // `A=1<f` and `"x"0<f` are one word with the digit in it.
    word.parent()
        .is_some_and(|parent| {
            matches!(
                parent.kind(),
                "command" | "command_name" | "file_redirect" | "herestring_redirect"
            )
        })
        .then_some(word)
}

/// A redirection that replaces standard input: `<`, `<<`, `<<<`, `<&` or `<>` on descriptor 0 (or none).
fn feeds_stdin<'t>(ast: Ast<'_>, root: Node<'t>, redirect: Node<'t>) -> bool {
    let descriptor = ast
        .children(redirect)
        .into_iter()
        .find(|child| child.kind() == "file_descriptor")
        .or_else(|| descriptor_word(ast, root, redirect))
        .map(|node| ast.text(node));
    if let Some(descriptor) = descriptor
        && descriptor
            .trim()
            .parse::<f64>()
            .ok()
            .is_none_or(|value| value != 0.0)
    {
        return false;
    }
    if redirect.kind() != "file_redirect" || misread_herestring(ast, redirect) {
        return true;
    }
    ast.children(redirect)
        .into_iter()
        .find(|child| !child.is_named())
        .is_some_and(|child| ast.text(child).starts_with('<'))
}

/// The source text of a redirection; a here-document shows its start word, not the body.
/// When a file redirection's destination resolves to a known plain variable value (`OUT=/tmp/a; cmd > "$OUT"`),
/// spell that resolved path so the team gate sees a fixed target rather than an unknown computed redirection.
fn redirect_text<'t>(
    ast: Ast<'_>,
    root: Node<'t>,
    redirect: Node<'t>,
    variables: &LiteralVariables,
    word: &dyn Fn(Node<'t>) -> Option<String>,
) -> String {
    let start = ast
        .children(redirect)
        .into_iter()
        .find(|child| child.kind() == "heredoc_start");
    let destination = ast
        .named(redirect)
        .into_iter()
        .find(|child| child.kind() != "file_descriptor");
    let end = start.or(if trailing_words(ast, redirect).is_empty() {
        None
    } else {
        destination
    });
    let whole = ast.text(redirect);
    let mut text = match end {
        Some(end) => whole
            .get(..end.end_byte() - redirect.start_byte())
            .unwrap_or(whole)
            .to_owned(),
        None => whole.to_owned(),
    };
    if redirect.kind() == "file_redirect"
        && !misread_herestring(ast, redirect)
        && let Some(dest) = destination
        && word(dest).is_none()
        && let Some(resolved) = resolved_word(ast, dest, variables, word)
        && !resolved.contains(['$', '`', '*', '?', '['])
    {
        let rel_start = dest.start_byte() - redirect.start_byte();
        let rel_end = (dest.end_byte() - redirect.start_byte()).min(text.len());
        if rel_start <= rel_end
            && text.is_char_boundary(rel_start)
            && text.is_char_boundary(rel_end)
        {
            text.replace_range(rel_start..rel_end, &resolved);
        }
    }
    // A here-string the grammar split into `<<` and `< word` (`cat > f <<< hi`) is shown as written.
    let split = if misread_herestring(ast, redirect) && !whole.contains("<<<") {
        "<<"
    } else {
        ""
    };
    let descriptor = descriptor_word(ast, root, redirect).map_or("", |node| ast.text(node));
    format!("{descriptor}{split}{text}")
}

fn is_body_of(wrapper: Node<'_>, node: Node<'_>) -> bool {
    wrapper.kind() == "redirected_statement"
        && wrapper
            .child_by_field_name("body")
            .is_some_and(|body| body.id() == node.id())
}

/// The redirections that apply to `command` itself: its own, and those of the statement that wraps it.
fn redirects_of<'t>(ast: Ast<'_>, command: Node<'t>) -> Vec<Node<'t>> {
    let mut own: Vec<Node<'t>> = ast
        .named(command)
        .into_iter()
        .filter(|child| is_redirect(*child))
        .collect();
    if let Some(wrapper) = command.parent()
        && is_body_of(wrapper, command)
    {
        own.extend(
            ast.named(wrapper)
                .into_iter()
                .filter(|child| is_redirect(*child)),
        );
    }
    own
}

/// Standard input the command's own redirections give it: a here-document or here-string, or a file.
fn own_stdin<'t>(ast: Ast<'_>, root: Node<'t>, command: Node<'t>) -> Option<Stdin> {
    let own: Vec<Node<'t>> = redirects_of(ast, command)
        .into_iter()
        .filter(|redirect| feeds_stdin(ast, root, *redirect))
        .collect();
    if own
        .iter()
        .any(|redirect| redirect.kind() != "file_redirect" || misread_herestring(ast, *redirect))
    {
        Some(Stdin::Heredoc)
    } else if own.is_empty() {
        None
    } else {
        Some(Stdin::File)
    }
}

/// Where standard input comes from: the command's own here-document or here-string, else a pipe or an input redirect around it.
fn stdin_of<'t>(
    ast: Ast<'_>,
    root: Node<'t>,
    command: Node<'t>,
    stages: &mut HashMap<usize, HashSet<usize>>,
) -> Option<Stdin> {
    let mut found = own_stdin(ast, root, command);
    if found == Some(Stdin::Heredoc) {
        return found;
    }
    let mut node = command;
    while let Some(up) = node.parent() {
        if up.kind() == "pipeline" {
            // A `|` before a stage feeds it (also when a here-document opens the pipeline and the first stage is bare).
            let fed = stages.entry(up.id()).or_insert_with(|| {
                let mut fed = HashSet::new();
                let mut piped = false;
                for child in ast.children(up) {
                    if child.is_named() {
                        if piped {
                            fed.insert(child.id());
                        }
                    } else if child.kind().starts_with('|') {
                        piped = true;
                    }
                }
                fed
            });
            if fed.contains(&node.id()) {
                return Some(Stdin::Pipe);
            }
        } else if is_body_of(up, node)
            && ast
                .named(up)
                .into_iter()
                .any(|child| is_redirect(child) && feeds_stdin(ast, root, child))
            && found.is_none()
        {
            found = Some(Stdin::File);
        }
        node = up;
    }
    found
}

/// The words of a command node in order: its assignments, its name and its arguments, including those the grammar put
/// inside a redirection, and not a digits-only word that is a redirection's descriptor.
fn words_of<'t>(ast: Ast<'_>, root: Node<'t>, command: Node<'t>) -> Vec<Node<'t>> {
    let redirects = redirects_of(ast, command);
    let descriptors: HashSet<usize> = redirects
        .iter()
        .filter_map(|redirect| descriptor_word(ast, root, *redirect).map(|word| word.start_byte()))
        .collect();
    let mut found: Vec<Node<'t>> = ast
        .named(command)
        .into_iter()
        .filter(|child| !is_redirect(*child) && child.kind() != "comment")
        .collect();
    for redirect in &redirects {
        found.extend(trailing_words(ast, *redirect));
    }
    found.retain(|word| !descriptors.contains(&word.start_byte()));
    found.sort_by_key(Node::start_byte);
    found
}

/// Words between a command and its here-document in the source but in no node: the grammar drops a lone `-` there
/// (`node a - <<'EOF'` parses as `node a`), and `-` is how `node` and `python` read their code from the document.
fn dropped_words(ast: Ast<'_>, command: Node<'_>) -> Vec<String> {
    let mut node = command;
    while let Some(wrapper) = node.parent() {
        if is_body_of(wrapper, node) {
            let Some(redirect) = ast
                .named(wrapper)
                .into_iter()
                .find(|child| is_redirect(*child))
            else {
                return Vec::new();
            };
            let gap = ast
                .src
                .get(node.end_byte()..redirect.start_byte())
                .unwrap_or("");
            return gap.split_whitespace().map(str::to_owned).collect();
        }
        if wrapper.end_byte() != node.end_byte() {
            return Vec::new();
        }
        node = wrapper;
    }
    Vec::new()
}

/// A word's value as the shell reads it: `static_word` plus a plain `$'…'` string; none for a `$"…"`.
fn literal_of(ast: Ast<'_>, node: Node<'_>) -> Option<String> {
    let inner = if node.kind() == "command_name" && node.named_child_count() == 1 {
        node.named_child(0).unwrap_or(node)
    } else {
        node
    };
    let text = ast.text(inner);
    if inner.kind() == "ansi_c_string" && !text.contains('\\') && text.len() >= 3 {
        return Some(text[2..text.len() - 1].to_owned());
    }
    static_word(ast, node)
}

/// A word's source text with line continuations removed; a `$"…"` keeps its `$`, which the grammar holds outside the string.
fn raw(ast: Ast<'_>, node: Node<'_>) -> String {
    let text = CONTINUATION.replace_all(ast.text(node), "").into_owned();
    if translated_string(node) {
        format!("${text}")
    } else {
        text
    }
}

/// Why a reader given `word`, which the line does not spell out, is opaque (`computed_option`).
fn computed_because(name: &str, word: &str) -> String {
    if name == "uniq" {
        format!(
            "`uniq` is given `{word}`, a word the line does not spell out, which may name its output file"
        )
    } else {
        format!(
            "`{name}` is given `{word}`, a word the line does not spell out, which may expand to an option that writes or runs a program; start it with a literal character (`./\"$F\"`){}",
            if name == "find" {
                ""
            } else {
                " or put `--` before it"
            }
        )
    }
}

/// The value of a word the parse could not spell out when it is literal text around integer arithmetic
/// (`"$((n+1)),$((n+4))p"` is `1,1p` for the sed guard); `None` for any other expansion or glob.
fn settled(raw: Option<&str>) -> Option<String> {
    let raw = raw?;
    if !ARITHMETIC.is_match(raw) {
        return None;
    }
    let inner = ARITHMETIC.replace_all(raw, "1").into_owned();
    let text = if inner.len() > 1 && inner.starts_with('"') && inner.ends_with('"') {
        inner[1..inner.len() - 1].to_owned()
    } else {
        inner
    };
    (!text.contains(['$', '`', '\\', '\'', '"', '*', '?', '[', '{', '~', '!'])).then_some(text)
}

/// Whether one command (`literals`/`raws`, program at `real`) is known to write nothing and run nothing, for the
/// reservation gate (`readingStage`): a reader the guard lists, or `sed` and `awk` whose script the guard reads. A word
/// the line does not spell out must not be able to become an option. Behind an input runner only a reader.
fn reading_stage(
    literals: &[Word],
    raws: &[String],
    real: usize,
    input: Option<&RunInput>,
) -> bool {
    let Some(Some(name)) = literals.get(real) else {
        return false;
    };
    let tokens: Vec<Word> = literals[real..]
        .iter()
        .enumerate()
        .map(|(at, word)| {
            word.clone()
                .or_else(|| settled(raws.get(real + at).map(String::as_str)))
        })
        .collect();
    if reads(&tokens, input, Some(raws.get(real..).unwrap_or(&[]))) {
        return true;
    }
    if input.is_some() {
        return false;
    }
    let args = &tokens[1..];
    let end = args.iter().position(|w| w.as_deref() == Some("--"));
    let blind = args.iter().enumerate().any(|(at, word)| {
        if word.is_some() || end.is_some_and(|end| at >= end) {
            return false;
        }
        let raw = raws.get(real + 1 + at).map_or("", String::as_str);
        splits(raw) || !is(&STARTS_LITERAL, raw)
    });
    if blind {
        return false;
    }
    if name == "sed" {
        let written = sed_writes(args);
        return !sed_in_place(args) && written.writes.is_empty() && written.unread.is_none();
    }
    awk_words(name, args).is_some() && awk_effect(name, args).is_none()
}

struct Walk<'a> {
    out: &'a mut Collected,
    depth: usize,
}

impl Walk<'_> {
    /// Adds one command and, from what it runs, the commands in the code it passes on.
    #[allow(clippy::too_many_lines)]
    fn add(
        &mut self,
        words: Vec<String>,
        literals: Vec<Word>,
        first: usize,
        redirects: Vec<String>,
        stdin: Option<Stdin>,
    ) {
        let depth = self.depth;
        let real = wrapped_command(&literals, first);
        let index = self.out.commands.len();
        self.out.commands.push(ParsedCommand {
            words: words.clone(),
            literals: literals.clone(),
            program: real.filter(|real| *real < literals.len()),
            redirects,
            stdin,
            ..ParsedCommand::default()
        });
        self.out.count += 1;
        // Marks the entry opaque because it runs a program the line names, keeping the first reason.
        let runs_program = |out: &mut Collected, because: Option<String>| {
            if let Some(because) = because {
                let entry = &mut out.commands[index];
                entry.opaque = true;
                entry.swaps_program = true;
                if entry.opaque_because.is_none() {
                    entry.opaque_because = Some(because);
                }
            }
        };
        let set_opaque = |out: &mut Collected| out.commands[index].opaque = true;
        // A variable set in front that swaps the program run, or an `env` option that changes where it is looked up.
        let runs_name = real
            .and_then(|real| literals.get(real).cloned().flatten())
            .map(|runs| base(&runs).to_owned());
        let mut in_env = false;
        for at in 0..real.unwrap_or(literals.len()) {
            let word = literals
                .get(at)
                .cloned()
                .flatten()
                .or_else(|| words.get(at).cloned())
                .unwrap_or_default();
            runs_program(
                self.out,
                setting_risk_as_written(&word, runs_name.as_deref()),
            );
            if is_wrapper(&word) {
                in_env = base(&word) == "env";
            } else if in_env && word.starts_with('-') {
                let next = literals
                    .get(at + 1)
                    .cloned()
                    .flatten()
                    .or_else(|| words.get(at + 1).cloned());
                runs_program(self.out, env_lookup_swap(&word, next.as_deref()));
            }
        }
        let nest = |out: &mut Collected, script: Option<String>| {
            let inner = script
                .filter(|_| depth < MAX_NESTING)
                .and_then(|script| collect(&script, depth + 1));
            let Some(inner) = inner else {
                out.commands[index].opaque = true;
                return;
            };
            for mut command in inner.commands {
                if command.stdin.is_none() {
                    command.stdin = stdin;
                }
                out.commands.push(command);
            }
            out.functions.extend(inner.functions);
        };
        let Some(real) = real else {
            // `env -S` splits its string into the command and its arguments; a string using `${VAR}` or `\` is not
            // read here. Otherwise the wrapper's command is hidden: whatever it runs cannot be read.
            let script = split_string(&literals, first).and_then(|split| {
                let value = split.value?;
                if value.contains('\\') || value.contains("${") {
                    return None;
                }
                Some(format!(
                    "{value} {}",
                    words.get(split.end..).unwrap_or(&[]).join(" ")
                ))
            });
            nest(self.out, script);
            return;
        };
        // Behind `xargs` or `parallel`, words read at run time may name the program: what it runs cannot be read.
        let input = run_input(&literals, first, real);
        if input.as_ref().is_some_and(|input| input.program_from_input) {
            set_opaque(self.out);
            return;
        }
        // A bare wrapper (`exec 0<file`) runs nothing.
        if real >= literals.len() {
            return;
        }
        // A computed program name (`$X a b`, `$(…) a b`) hides which program runs.
        let Some(program) = literals[real].clone() else {
            set_opaque(self.out);
            return;
        };
        let name = base(&program).to_owned();
        let args = &literals[real + 1..];
        let arg_raws = words.get(real + 1..).unwrap_or(&[]);
        if let Some(input) = &input
            && input_may_write(&name, args, input)
        {
            set_opaque(self.out);
        }
        // A reader with a writing option given a word the line does not spell out may be given that option.
        if let Some(computed) = computed_option(&name, args, Some(arg_raws)) {
            let entry = &mut self.out.commands[index];
            entry.opaque = true;
            entry.opaque_because = Some(computed_because(&name, &computed));
        }
        if name == "git" {
            runs_program(self.out, git_program(args, arg_raws));
        }
        // A command that is the program itself, or `xargs` in front of it, and nothing before it that swaps what runs.
        if !self.out.commands[index].opaque
            && first == 0
            && (real == 0 || base(literals[0].as_deref().unwrap_or("")) == "xargs")
            && reading_stage(&literals, &words, real, input.as_ref())
        {
            self.out.commands[index].reads = true;
        }
        if TABLES.shells.contains(name.as_str()) {
            // The script is the first operand once the options are read; `-s` reads it from stdin whatever follows.
            let mut operands: Vec<Word> = Vec::new();
            let mut options: Vec<Word> = Vec::new();
            let mut at = 0;
            while at < args.len() {
                let word = args[at].clone();
                if word.as_deref() == Some("--") {
                    operands.extend(args[at + 1..].iter().cloned());
                    break;
                }
                if word
                    .as_deref()
                    .is_some_and(|w| matches!(w, "-o" | "-O" | "+o" | "+O"))
                {
                    at += 1;
                }
                if word.as_deref().is_none_or(|w| !w.starts_with('-')) {
                    operands.push(word);
                } else {
                    options.push(word);
                }
                at += 1;
            }
            let code_flag = options
                .iter()
                .any(|w| w.as_deref().is_some_and(|w| is(&SHELL_CODE_FLAG, w)));
            if code_flag {
                match operands.first() {
                    Some(script) => nest(self.out, script.clone()),
                    None => set_opaque(self.out),
                }
            } else if stdin.is_some()
                && (operands.is_empty() || options.iter().any(|w| w.as_deref() == Some("-s")))
            {
                // Without `-c` a shell runs a script file, or reads its script from standard input.
                set_opaque(self.out);
            }
        } else if name == "eval" {
            let script = if args.iter().any(Option::is_none) {
                None
            } else {
                Some(args.iter().flatten().cloned().collect::<Vec<_>>().join(" "))
            };
            nest(self.out, script);
        } else if name == "trap" {
            if let Some(at) = args
                .iter()
                .position(|w| w.as_deref().is_none_or(|w| !w.starts_with('-')))
            {
                nest(self.out, args[at].clone());
            }
        } else if name == "source" || name == "." {
            if args
                .iter()
                .any(|w| w.as_deref().is_none_or(|w| is(&STDIN_SOURCE, w)))
                || arg_raws.iter().any(|w| w.starts_with("<("))
            {
                set_opaque(self.out);
            }
        } else if name == "find" {
            for (at, word) in args.iter().enumerate() {
                if !word.as_deref().is_some_and(|w| FIND_EXEC.contains(&w)) {
                    continue;
                }
                let mut end = at + 1;
                while end < args.len() && !matches!(args[end].as_deref(), Some(";" | "+")) {
                    end += 1;
                }
                let from = real + 2 + at;
                if end > at + 1 && depth < MAX_NESTING {
                    let to = real + 1 + end;
                    let mut inner = Walk {
                        out: &mut *self.out,
                        depth: depth + 1,
                    };
                    inner.add(
                        words[from..to].to_vec(),
                        literals[from..to].to_vec(),
                        0,
                        Vec::new(),
                        None,
                    );
                }
            }
        }
    }
}

/// Every command and function definition in `root`; `None` when there are too many to walk.
fn walk(ast: Ast<'_>, root: Node<'_>, depth: usize) -> Option<Collected> {
    let commands = ast.descendants(root, &["command"]);
    if commands.len() > MAX_COMMANDS {
        return None;
    }
    let mut out = Collected::default();
    let mut stages: HashMap<usize, HashSet<usize>> = HashMap::new();
    // The grammar leaves backticks in an unquoted here-document body as text; the shell runs them.
    for redirect in ast.descendants(root, &["heredoc_redirect"]) {
        let start = ast
            .children(redirect)
            .into_iter()
            .find(|child| child.kind() == "heredoc_start")
            .map_or("", |node| ast.text(node));
        if start.contains(['\'', '"', '\\']) {
            continue;
        }
        let body = ast
            .children(redirect)
            .into_iter()
            .find(|child| child.kind() == "heredoc_body")
            .map_or("", |node| ast.text(node));
        for found in BACKTICKS.captures_iter(body) {
            let script = found.get(1).map_or("", |m| m.as_str());
            let inner = if depth < MAX_NESTING {
                collect(script, depth + 1)
            } else {
                None
            };
            match inner {
                Some(inner) => {
                    out.commands.extend(inner.commands);
                    out.functions.extend(inner.functions);
                }
                None => out.commands.push(ParsedCommand {
                    words: vec!["bash".to_owned()],
                    literals: vec![Some("bash".to_owned())],
                    program: Some(0),
                    opaque: true,
                    ..ParsedCommand::default()
                }),
            }
        }
    }
    // Arithmetic on a variable whose value the line does not show evaluates that value as code.
    if let Some(arithmetic) = hidden_arithmetic(ast, root) {
        out.commands.push(ParsedCommand {
            opaque_because: Some(format!(
                "the arithmetic `{}` names a variable whose value the line does not show, and bash evaluates that value as an expression that can run a command; give the variable a number in the line (`S=0`, `S=$(date +%s)`)",
                arithmetic.trim()
            )),
            words: vec![arithmetic],
            literals: vec![None],
            program: Some(0),
            opaque: true,
            hidden_arithmetic: true,
            ..ParsedCommand::default()
        });
    }
    // A bare `exec` with input redirections changes standard input for the rest of the script.
    let mut inherited: Option<Stdin> = None;
    let static_of = |node: Node<'_>| static_word(ast, node);
    let literal = |node: Node<'_>| literal_of(ast, node);
    let variables = literal_variables(ast, root, &static_of);
    for command in commands {
        let nodes = words_of(ast, root, command);
        let Some(first) = nodes
            .iter()
            .position(|node| node.kind() != "variable_assignment")
        else {
            continue;
        };
        let redirects: Vec<String> = redirects_of(ast, command)
            .into_iter()
            .map(|redirect| redirect_text(ast, root, redirect, &variables, &literal))
            .collect();
        // Arguments read a variable the line gave a plain literal; the program name does not.
        let mut all: Vec<Word> = nodes
            .iter()
            .map(|node| match node.kind() {
                "variable_assignment" => None,
                "command_name" => literal_of(ast, *node),
                _ => resolved_word(ast, *node, &variables, &literal),
            })
            .collect();
        let dropped = dropped_words(ast, command);
        let mut raws: Vec<String> = nodes.iter().map(|node| raw(ast, *node)).collect();
        raws.extend(dropped.iter().cloned());
        all.extend(dropped.into_iter().map(Some));
        let stdin = stdin_of(ast, root, command, &mut stages).or(inherited);
        Walk {
            out: &mut out,
            depth,
        }
        .add(raws, all.clone(), first, redirects, stdin);
        if base(all[first].as_deref().unwrap_or("")) == "exec"
            && wrapped_command(&all, first) == Some(all.len())
        {
            inherited = own_stdin(ast, root, command).or(inherited);
        }
        if out.count > MAX_COMMANDS {
            return None;
        }
    }
    // A program-facing variable set outside a command reaches the commands after it, and `[[ -v 'a[$(cmd)]' ]]` runs
    // what its subscript names. Use `$ENV` so the refusal states `opaque_because` directly instead of blaming `git`.
    // A non-program-facing `export` (`export OCTOCODE_LANE=tinyeditor`) is a harmless builtin for path-scoping, while
    // still visible as an `export` command so `onlyAllowedReaders` rejects exported variables before computed readers.
    if let Some(because) = program_swap(ast, root, false) {
        out.commands.push(ParsedCommand {
            words: vec!["$ENV".to_owned()],
            literals: vec![None],
            opaque: true,
            swaps_program: true,
            opaque_because: Some(because),
            ..ParsedCommand::default()
        });
    } else if non_data_export(ast, root) {
        out.commands.push(ParsedCommand {
            words: vec!["export".to_owned()],
            literals: vec![Some("export".to_owned())],
            program: Some(0),
            ..ParsedCommand::default()
        });
    }
    for definition in ast.descendants(root, &["function_definition"]) {
        if let Some(name) = definition.child_by_field_name("name") {
            let name = ast.text(name);
            if !name.is_empty() {
                out.functions.push(name.to_owned());
            }
        }
    }
    Some(out)
}

fn collect(script: &str, depth: usize) -> Option<Collected> {
    parse_bash(script, |ast, root| walk(ast, root, depth)).flatten()
}

/// The parsed commands of `command` (`parsedShell`); `None` when the parse failed (errors, size, time).
pub(crate) fn parsed_shell(command: &str) -> Option<ParsedShell> {
    collect(&unroll_loops(command), 0).map(|found| ParsedShell {
        commands: found.commands,
        functions: found.functions,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn programs(command: &str) -> Vec<Option<String>> {
        parsed_shell(command)
            .map(|shell| {
                shell
                    .commands
                    .iter()
                    .map(|c| c.program.and_then(|at| c.literals[at].clone()))
                    .collect()
            })
            .unwrap_or_default()
    }

    #[test]
    fn finds_commands_in_every_construct_and_nested_scripts() {
        assert_eq!(
            programs("a && { b; } | c $(d) `e`"),
            vec![
                Some("a".to_owned()),
                Some("b".to_owned()),
                Some("c".to_owned()),
                Some("d".to_owned()),
                Some("e".to_owned()),
            ]
        );
        assert_eq!(
            programs("bash -c 'node x.js'"),
            vec![Some("bash".to_owned()), Some("node".to_owned())]
        );
        assert_eq!(
            programs("find . -exec rm {} ;"),
            vec![Some("find".to_owned()), Some("rm".to_owned())]
        );
        assert!(parsed_shell("echo 'unterminated").is_none());
    }

    #[test]
    fn marks_stdin_reads_and_opaque_code() {
        let shell = parsed_shell("cat a | python3 -").expect("parses");
        assert!(shell.commands[0].reads);
        assert_eq!(shell.commands[1].stdin, Some(Stdin::Pipe));
        let shell = parsed_shell("python3 - <<'EOF'\nprint(1)\nEOF").expect("parses");
        assert_eq!(shell.commands[0].stdin, Some(Stdin::Heredoc));
        assert_eq!(
            shell.commands[0].literals.last(),
            Some(&Some("-".to_owned()))
        );
        let shell = parsed_shell("echo x | bash").expect("parses");
        assert!(shell.commands[1].opaque);
        let shell = parsed_shell("eval $X").expect("parses");
        assert!(shell.commands[0].opaque);
        let shell = parsed_shell("PATH=/tmp/x cat f").expect("parses");
        assert!(shell.commands[0].swaps_program);
        let shell = parsed_shell("f() { :; }; git -c core.pager=less log").expect("parses");
        assert_eq!(shell.functions, vec!["f".to_owned()]);
        assert!(shell.commands.iter().any(|c| c.swaps_program));
        let shell = parsed_shell("echo $((n-h))").expect("parses");
        assert!(shell.commands.iter().any(|c| c.hidden_arithmetic));
        let shell = parsed_shell("sort $X in").expect("parses");
        assert!(shell.commands[0].opaque_because.is_some());
    }

    #[test]
    fn non_program_facing_exports_stay_scopable_while_program_swaps_stay_opaque() {
        let benign = parsed_shell("export OCTOCODE_LANE=tinyeditor\ncargo fmt -- crates/a.rs")
            .expect("parses");
        assert!(
            benign
                .commands
                .iter()
                .all(|c| !c.opaque && !c.swaps_program)
        );
        assert!(benign.commands.iter().any(|c| c.words == ["export"]));

        for swapped in [
            "export PATH=/tmp/x; cargo fmt -- crates/a.rs",
            "export NODE_OPTIONS=--require=/tmp/x.js; node -e 1",
            "export GIT_SSH_COMMAND; git status",
        ] {
            let parsed = parsed_shell(swapped).expect("parses");
            let swap = parsed
                .commands
                .iter()
                .find(|c| c.swaps_program)
                .unwrap_or_else(|| panic!("expected swaps_program for {swapped}"));
            assert!(swap.opaque);
            assert_ne!(swap.words, ["git"]);
        }

        let resolved =
            parsed_shell("OUT=/tmp/check.log; sh scripts/check.sh > \"$OUT\"").expect("parses");
        assert_eq!(resolved.commands[0].redirects, vec!["> /tmp/check.log"]);

        let numeric_wc =
            parsed_shell("n=$(wc -l < crates/a.rs); echo $((n <= 400))").expect("parses");
        assert!(numeric_wc.commands.iter().all(|c| !c.hidden_arithmetic));
    }
}
