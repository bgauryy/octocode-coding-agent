//! The parse of one command line as the shell checks read it: the simple commands with their words, the file targets
//! and whether the parse was complete. Ports `bash-syntax.ts` (`bashSyntax`) and the executable walk of
//! `bash-wrappers.ts` (`bashCandidates`).

use super::ast::{Ast, MAX_BYTES, herestring_error, misread_herestring, parse_tree, static_word};
use super::cwd::{Dirs, RELATIVE_AFTER_CD, directories_at, directory_command, directory_states};
use super::variables::{literal_variables, resolved_word};
use super::words::wrapped_command;
use crate::static_regex;
use regex::Regex;
use std::sync::LazyLock;
use tree_sitter::Node;

const MAX_NODES: usize = 16_384;
const MAX_DEPTH: usize = 128;
const KNOWN: [&str; 26] = [
    "program",
    "command",
    "command_name",
    "word",
    "raw_string",
    "ansi_c_string",
    "string",
    "string_content",
    "concatenation",
    "escape_sequence",
    "simple_expansion",
    "expansion",
    "variable_name",
    "variable_assignment",
    "special_variable_name",
    "number",
    "comment",
    "list",
    "pipeline",
    "subshell",
    "command_substitution",
    "process_substitution",
    "redirected_statement",
    "file_redirect",
    "file_descriptor",
    "herestring_redirect",
];

#[derive(Clone, Debug)]
pub(crate) struct Token {
    pub(crate) raw: String,
    pub(crate) literal: Option<String>,
    /// Byte offsets in the command's `raw`.
    pub(crate) start: usize,
    pub(crate) end: usize,
}

#[derive(Clone, Debug, Default)]
pub(crate) struct Command {
    /// The command's source text, with the redirections of the statement that wraps it.
    pub(crate) raw: String,
    pub(crate) tokens: Vec<Token>,
    pub(crate) assignments: Vec<(String, String)>,
    pub(crate) ambiguous_redirect: bool,
    /// The directory prefixes this command may run in; `None` when a `cd` before it cannot be followed.
    pub(crate) dirs: Dirs,
    pub(crate) moves_directory: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Kind {
    Read,
    Write,
}

#[derive(Clone, Debug)]
pub(crate) struct Target {
    pub(crate) kind: Kind,
    pub(crate) raw: String,
    pub(crate) path: Option<String>,
    pub(crate) uncertain: Option<String>,
    pub(crate) policy_only: bool,
    pub(crate) dirs: Dirs,
    pub(crate) position: usize,
}

#[derive(Clone, Debug)]
pub(crate) struct Syntax {
    /// No pipeline, subshell or substitution: the line is one or more plain commands.
    pub(crate) whole_allow: bool,
    pub(crate) commands: Vec<Command>,
    pub(crate) incomplete: bool,
    /// Why the parse is incomplete: the first construct it does not model or the limit it hit.
    pub(crate) unsupported: Option<String>,
    pub(crate) targets: Vec<Target>,
}

impl Default for Syntax {
    fn default() -> Self {
        Self {
            whole_allow: true,
            commands: Vec::new(),
            incomplete: false,
            unsupported: None,
            targets: Vec::new(),
        }
    }
}

impl Syntax {
    fn incomplete(&mut self, reason: impl FnOnce() -> String) {
        self.incomplete = true;
        if self.unsupported.is_none() {
            self.unsupported = Some(reason());
        }
    }
}

const UNRESOLVED: &str = "Bash parse unavailable";

fn unresolved(mut result: Syntax, reason: &str) -> Syntax {
    result.incomplete(|| reason.to_owned());
    for kind in [Kind::Read, Kind::Write] {
        result.targets.push(Target {
            kind,
            raw: "unresolved Bash file effects".to_owned(),
            path: None,
            uncertain: Some(UNRESOLVED.to_owned()),
            policy_only: false,
            dirs: None,
            position: 0,
        });
    }
    result
}

/// Whether `dir` is absolute (POSIX).
fn is_absolute(path: &str) -> bool {
    path.starts_with('/')
}

static CAT_OPTION: LazyLock<Regex> = LazyLock::new(|| {
    static_regex(r"^(?:-[AbeEnstTuv]+|--(?:show-all|number-nonblank|show-ends|number|squeeze-blank|show-tabs|show-nonprinting))$")
});
static WC_OPTION: LazyLock<Regex> = LazyLock::new(|| {
    static_regex(r"^(?:-[clmwL]+|--(?:bytes|chars|lines|words|max-line-length))$")
});
static HEAD_OPTION: LazyLock<Regex> = LazyLock::new(|| {
    static_regex(r"^(?:-[qv]+|-[nc][+-]?[0-9]+[bBkKmMgGtTpPeEzZyY]?|-[0-9]+|--(?:quiet|silent|verbose)|--(?:lines|bytes)=[+-]?[0-9]+[bBkKmMgGtTpPeEzZyY]?)$")
});
static COUNT: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"^[+-]?[0-9]+[bBkKmMgGtTpPeEzZyY]?$"));
static COUNT_OPTION: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"^(?:-[nc]|--lines|--bytes)$"));
static TEE_OPTION: LazyLock<Regex> = LazyLock::new(|| {
    static_regex(r"^(?:-[ai]+|--append|--ignore-interrupts|--output-error(?:=.*)?)$")
});
static PLUS_NUMBER: LazyLock<Regex> = LazyLock::new(|| static_regex(r"^\+[0-9]+$"));

fn matches(re: &LazyLock<Regex>, text: &str) -> bool {
    re.is_match(text)
}

#[cfg(test)]
pub(crate) fn touch_static_regexes() {
    let _ = (
        &*CAT_OPTION,
        &*WC_OPTION,
        &*HEAD_OPTION,
        &*COUNT,
        &*COUNT_OPTION,
        &*TEE_OPTION,
        &*PLUS_NUMBER,
    );
}

/// The indexes of the commands a wrapper line may run: the first word, then each command after a wrapper's options
/// (`bashCandidates(command, "deny").executables`).
pub(crate) fn executables(command: &Command) -> Vec<usize> {
    bash_candidates(command, false).executables
}

/// The command texts a source permission rule (`Bash(git push:*)`) is matched against, keeping the raw spelling: the
/// whole command, then the command after assignments and after each wrapper (`bashCandidates`). It is not the
/// destructive-command classifier.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct Candidates {
    pub(crate) candidates: Vec<String>,
    pub(crate) executables: Vec<usize>,
    /// A wrapper that runs a command later or many times (`watch`, `find -exec`): a prefix allow cannot cover it.
    pub(crate) prefix_approval_blocked: bool,
    pub(crate) unsupported: bool,
}

/// `bashCandidates`: for an allow rule (`allow`), assignments other than `NODE_ENV` add no candidate and `time -p`
/// stops the projection. Words whose literal differs from the source are projected again by their literal.
pub(crate) fn bash_candidates(command: &Command, allow: bool) -> Candidates {
    let mut result = project(command, false, allow);
    if command
        .tokens
        .iter()
        .any(|t| t.literal.as_ref().is_some_and(|l| *l != t.raw))
    {
        let literal = project(command, true, allow);
        result.prefix_approval_blocked |= literal.prefix_approval_blocked;
        for index in literal.executables {
            if !result.executables.contains(&index) {
                result.executables.push(index);
            }
        }
    }
    result
}

const CANDIDATE_WRAPPERS: [&str; 9] = [
    "timeout", "time", "nice", "nohup", "stdbuf", "command", "builtin", "noglob", "xargs",
];
const EXEC_WRAPPERS: [&str; 4] = ["watch", "setsid", "ionice", "flock"];
const FIND_EFFECTS: [&str; 10] = [
    "-exec",
    "-execdir",
    "-ok",
    "-okdir",
    "-delete",
    "-rm",
    "-fprint",
    "-fprint0",
    "-fprintf",
    "-files0-from",
];
const SAFE_ASSIGNMENTS: [&str; 1] = ["NODE_ENV"];

fn project(command: &Command, literal: bool, allow: bool) -> Candidates {
    let words: Vec<String> = command
        .tokens
        .iter()
        .map(|t| {
            if literal {
                t.literal.clone().unwrap_or_else(|| t.raw.clone())
            } else {
                t.raw.clone()
            }
        })
        .collect();
    let mut result = Candidates {
        candidates: vec![command.raw.clone()],
        executables: vec![0],
        ..Candidates::default()
    };
    // The literal of the word at `index` and the source after it.
    let normalized_at = |index: usize| {
        let token = &command.tokens[index];
        let shown = token.literal.as_deref().unwrap_or(&words[index]);
        format!("{shown}{}", command.raw.get(token.end..).unwrap_or(""))
    };
    if let Some(first) = command.tokens.first()
        && first.literal.is_some()
    {
        result.candidates.push(format!(
            "{}{}",
            command.raw.get(..first.start).unwrap_or(""),
            normalized_at(0)
        ));
    }
    let blocked_assignments = allow
        && command
            .assignments
            .iter()
            .any(|(name, _)| !SAFE_ASSIGNMENTS.contains(&name.as_str()));
    if !blocked_assignments && !command.assignments.is_empty() && !words.is_empty() {
        result.candidates.push(normalized_at(0));
    }
    let mut cursor = 0usize;
    let get = |at: usize| words.get(at).map_or("", String::as_str);
    for depth in 0..32 {
        if cursor >= words.len() {
            break;
        }
        let wrapper = command.tokens[cursor]
            .literal
            .clone()
            .unwrap_or_else(|| words[cursor].clone());
        if EXEC_WRAPPERS.contains(&wrapper.as_str())
            || (wrapper == "find"
                && command.tokens[cursor + 1..].iter().any(|token| {
                    token
                        .literal
                        .as_deref()
                        .is_none_or(|l| FIND_EFFECTS.contains(&l))
                }))
        {
            result.prefix_approval_blocked = true;
        }
        if !CANDIDATE_WRAPPERS.contains(&wrapper.as_str()) {
            break;
        }
        if command.ambiguous_redirect {
            result.unsupported = true;
            break;
        }
        let mut next = cursor + 1;
        if wrapper == "command" && matches!(get(next), "-v" | "-V") {
            break;
        }
        if wrapper == "xargs" && get(next).starts_with('-') {
            break;
        }
        match wrapper.as_str() {
            "nice" => {
                if get(next) == "-n" {
                    next += 2;
                } else if get(next).starts_with('-') {
                    break;
                }
            }
            "time" => {
                if get(next) == "-p" && !allow {
                    next += 1;
                } else if get(next).starts_with('-') {
                    break;
                }
            }
            "command" => {
                if get(next) == "-p" {
                    next += 1;
                }
            }
            "timeout" => {
                let mut unsupported = false;
                while get(next).starts_with('-') {
                    let option = get(next);
                    if option == "--" {
                        next += 1;
                        break;
                    }
                    if matches!(option, "-s" | "-k" | "--signal" | "--kill-after") {
                        next += 2;
                        continue;
                    }
                    if ((option.starts_with("--signal=") && option.len() > 9)
                        || (option.starts_with("--kill-after=") && option.len() > 13))
                        || matches!(
                            option,
                            "--foreground" | "--preserve-status" | "-v" | "--verbose"
                        )
                    {
                        next += 1;
                        continue;
                    }
                    unsupported = true;
                    break;
                }
                if unsupported || !is_duration(get(next)) {
                    result.unsupported = true;
                    break;
                }
                next += 1;
            }
            "stdbuf" => {
                let word = get(next);
                let long = ["--input", "--output", "--error"]
                    .iter()
                    .any(|name| word == *name || word.starts_with(&format!("{name}=")));
                if long || matches!(word, "-i" | "-o" | "-e") {
                    break;
                }
                while {
                    let w = get(next);
                    w.len() > 2
                        && w.starts_with('-')
                        && matches!(w.as_bytes()[1], b'i' | b'o' | b'e')
                } {
                    next += 1;
                }
            }
            _ => {}
        }
        if get(next) == "--" {
            next += 1;
        }
        if words
            .get(next)
            .is_none_or(|w| w.is_empty() || w.starts_with('-'))
        {
            result.unsupported = true;
            break;
        }
        cursor = next;
        result.executables.push(cursor);
        if !blocked_assignments {
            result.candidates.push(normalized_at(cursor));
        }
        if depth == 31
            && CANDIDATE_WRAPPERS.contains(
                &command.tokens[cursor]
                    .literal
                    .as_deref()
                    .unwrap_or(&words[cursor]),
            )
        {
            result.unsupported = true;
        }
    }
    result
}

/// `^\d+(?:\.\d+)?[smhd]?$`.
fn is_duration(word: &str) -> bool {
    let body = word.strip_suffix(['s', 'm', 'h', 'd']).unwrap_or(word);
    let mut parts = body.splitn(2, '.');
    let whole = parts.next().unwrap_or("");
    let fraction = parts.next();
    !whole.is_empty()
        && whole.chars().all(|c| c.is_ascii_digit())
        && fraction.is_none_or(|f| !f.is_empty() && f.chars().all(|c| c.is_ascii_digit()))
}

/// The parse of `source`.
pub(crate) fn parse_syntax(source: &str) -> Syntax {
    if source.len() > MAX_BYTES {
        return unresolved(
            Syntax::default(),
            &format!("command over {MAX_BYTES} bytes"),
        );
    }
    let tree = parse_tree(source);
    parse_syntax_with_tree(source, tree.as_ref())
}

/// The parse of `source` reusing an already-parsed `tree` when the caller holds one.
pub(crate) fn parse_syntax_with_tree(source: &str, tree: Option<&tree_sitter::Tree>) -> Syntax {
    if source.len() > MAX_BYTES {
        return unresolved(
            Syntax::default(),
            &format!("command over {MAX_BYTES} bytes"),
        );
    }
    let Some(tree) = tree else {
        return unresolved(Syntax::default(), "parse unavailable");
    };
    let ast = Ast { src: source };
    let root = tree.root_node();
    let mut result = Syntax::default();
    let started = std::time::Instant::now();
    let word_static = |node: Node<'_>| static_word(ast, node);
    let variables = literal_variables(ast, root, &word_static);
    let word = |node: Node<'_>| resolved_word(ast, node, &variables, &word_static);
    let states = directory_states(ast, root, &word);
    let mut pending: Vec<(Node<'_>, usize)> = vec![(root, 0)];
    let mut count = 0usize;
    let mut directory_changes: Vec<usize> = Vec::new();
    while let Some((node, depth)) = pending.pop() {
        count += 1;
        if count > MAX_NODES
            || depth > MAX_DEPTH
            || started.elapsed() > std::time::Duration::from_millis(1000)
        {
            return unresolved(result, "parse size, depth or time limit");
        }
        if matches!(
            node.kind(),
            "pipeline" | "subshell" | "command_substitution" | "process_substitution"
        ) {
            result.whole_allow = false;
        }
        // A missing node, a syntax error (but a misread here-string) and a construct the readers do not model.
        if node.is_missing() {
            result.incomplete(|| format!("missing {}", node.kind()));
        } else if node.is_error() && !herestring_error(ast, node) {
            result.incomplete(|| "syntax error".to_owned());
        } else if !node.is_error() && !KNOWN.contains(&node.kind()) {
            result.incomplete(|| node.kind().to_owned());
        }
        if node.kind() == "command" {
            read_command(
                ast,
                node,
                &word,
                &states,
                &mut result,
                &mut directory_changes,
            );
        }
        if node.kind() == "file_redirect" && !misread_herestring(ast, node) {
            file_redirect(ast, node, &word, &mut result);
        }
        let mut kids = ast.named(node);
        kids.reverse();
        pending.extend(kids.into_iter().map(|kid| (kid, depth + 1)));
    }
    for target in &mut result.targets {
        let spot = root.descendant_for_byte_range(target.position, target.position);
        let dirs = directories_at(ast, &states, spot);
        if dirs.is_some() {
            target.dirs = dirs;
        }
        if target
            .path
            .as_deref()
            .is_some_and(|p| !p.is_empty() && !is_absolute(p))
            && directory_changes.iter().any(|at| *at < target.position)
        {
            target.uncertain = Some(RELATIVE_AFTER_CD.to_owned());
        }
    }
    if result.commands.is_empty() {
        result.incomplete(|| "no command".to_owned());
    }
    result
}

fn file_redirect<'t>(
    ast: Ast<'_>,
    node: Node<'t>,
    word: &dyn Fn(Node<'t>) -> Option<String>,
    result: &mut Syntax,
) {
    let Some(destination) = node.child_by_field_name("destination") else {
        return;
    };
    let operator = ast
        .children(node)
        .into_iter()
        .find(|child| !child.is_named())
        .map(|child| ast.text(child).to_owned());
    let value = word(destination);
    if matches!(operator.as_deref(), Some(">&" | "<&"))
        && value
            .as_deref()
            .is_some_and(|v| v == "-" || (!v.is_empty() && v.chars().all(|c| c.is_ascii_digit())))
    {
        return;
    }
    if value.as_deref() != Some("/dev/null") {
        let dynamic = value.as_deref().is_none_or(|v| v.starts_with('~'));
        result.targets.push(Target {
            kind: if operator.as_deref().is_some_and(|o| o.starts_with('<')) {
                Kind::Read
            } else {
                Kind::Write
            },
            raw: ast.text(destination).to_owned(),
            path: value,
            uncertain: dynamic.then(|| "dynamic file target".to_owned()),
            policy_only: false,
            dirs: None,
            position: node.start_byte(),
        });
    }
}

fn read_command<'t>(
    ast: Ast<'_>,
    node: Node<'t>,
    word: &dyn Fn(Node<'t>) -> Option<String>,
    states: &std::collections::HashMap<usize, Dirs>,
    result: &mut Syntax,
    directory_changes: &mut Vec<usize>,
) {
    let name = node.child_by_field_name("name");
    let static_of = |n: Node<'t>| static_word(ast, n);
    let moves = directory_command(ast, node, &static_of).is_some();
    if moves {
        let mut scope = node.parent();
        let mut isolated = false;
        while let Some(current) = scope {
            if matches!(
                current.kind(),
                "subshell" | "pipeline" | "command_substitution" | "process_substitution"
            ) {
                isolated = true;
            }
            scope = current.parent();
        }
        if !isolated {
            directory_changes.push(match node.parent() {
                Some(parent) if parent.kind() == "redirected_statement" => parent.end_byte(),
                _ => node.end_byte(),
            });
        }
    }
    let parent = node.parent();
    let raw_node = match parent {
        Some(p)
            if p.kind() == "redirected_statement"
                && p.child_by_field_name("body")
                    .is_some_and(|b| b.id() == node.id()) =>
        {
            p
        }
        _ => node,
    };
    let mut token_nodes: Vec<Node<'t>> = name.into_iter().collect();
    token_nodes.extend(ast.fields(node, "argument"));
    let mut redirects = ast.fields(node, "redirect");
    if raw_node.id() != node.id() {
        redirects.extend(ast.fields(raw_node, "redirect"));
    }
    let dirs = directories_at(ast, states, Some(node));
    let name_id = name.map(|n| n.id());
    let raw_start = raw_node.start_byte();
    let command = Command {
        raw: ast.text(raw_node).to_owned(),
        tokens: token_nodes
            .iter()
            .map(|token| Token {
                raw: ast.text(*token).to_owned(),
                literal: if Some(token.id()) == name_id {
                    static_word(ast, *token)
                } else {
                    word(*token)
                },
                start: token.start_byte() - raw_start,
                end: token.end_byte() - raw_start,
            })
            .collect(),
        assignments: ast
            .named(node)
            .into_iter()
            .filter(|child| child.kind() == "variable_assignment")
            .map(|assignment| {
                (
                    assignment
                        .child_by_field_name("name")
                        .map_or(String::new(), |n| ast.text(n).to_owned()),
                    ast.text(assignment).to_owned(),
                )
            })
            .collect(),
        ambiguous_redirect: redirects.iter().any(|redirect| {
            ast.fields(*redirect, "destination").len() > 1
                || token_nodes
                    .iter()
                    .any(|token| token.start_byte() > redirect.start_byte())
        }),
        dirs,
        moves_directory: moves,
    };
    if name.is_none_or(|n| static_word(ast, n).is_none()) {
        result.incomplete(|| "computed program name".to_owned());
    }
    let literals: Vec<Option<String>> = command.tokens.iter().map(|t| t.literal.clone()).collect();
    let reader_index = executables(&command)
        .into_iter()
        .flat_map(|index| [index, wrapped_command(&literals, index).unwrap_or(index)])
        .find(|index| {
            command
                .tokens
                .get(*index)
                .and_then(|t| t.literal.as_deref())
                .is_some_and(|l| matches!(l, "tee" | "cat" | "head" | "tail" | "wc"))
        });
    result.commands.push(command.clone());
    if let Some(reader_index) = reader_index {
        reader_targets(ast, node, raw_start, &command, reader_index, word, result);
    }
}

fn reader_targets<'t>(
    ast: Ast<'_>,
    node: Node<'t>,
    raw_start: usize,
    command: &Command,
    reader_index: usize,
    word: &dyn Fn(Node<'t>) -> Option<String>,
    result: &mut Syntax,
) {
    let reader = command.tokens[reader_index]
        .literal
        .clone()
        .unwrap_or_default();
    let kind = if reader == "tee" {
        Kind::Write
    } else {
        Kind::Read
    };
    let mut count_value = false;
    let mut options = true;
    let mut redirected_body = node;
    while let Some(parent) = redirected_body.parent()
        && parent.kind() == "pipeline"
        && ast
            .last_named(parent)
            .is_some_and(|last| last.id() == redirected_body.id())
    {
        redirected_body = parent;
    }
    let mut redirects = ast.fields(node, "redirect");
    if let Some(parent) = redirected_body.parent()
        && parent.kind() == "redirected_statement"
    {
        redirects.extend(ast.fields(parent, "redirect"));
    }
    let mut arguments: Vec<Node<'t>> = ast.fields(node, "argument");
    for redirect in &redirects {
        arguments.extend(ast.fields(*redirect, "destination").into_iter().skip(1));
    }
    arguments.sort_by_key(tree_sitter::Node::start_byte);
    for argument in arguments {
        if argument.start_byte() < raw_start + command.tokens[reader_index].end {
            continue;
        }
        let value = word(argument);
        let position = argument.start_byte();
        let raw = ast.text(argument).to_owned();
        if count_value {
            count_value = false;
            let bad = value.as_deref().is_none_or(|v| !matches(&COUNT, v));
            result.targets.push(Target {
                kind: Kind::Read,
                raw,
                path: value,
                uncertain: bad.then(|| "unknown read count".to_owned()),
                policy_only: true,
                dirs: None,
                position,
            });
            continue;
        }
        if options && value.as_deref() == Some("--") {
            options = false;
            continue;
        }
        if reader != "tee" && value.as_deref() == Some("-") {
            options = false;
            if reader == "cat" {
                continue;
            }
        }
        if options
            && let Some(v) = value.as_deref().filter(|v| !v.is_empty())
            && reader != "tee"
        {
            if (reader == "head" || reader == "tail") && matches(&COUNT_OPTION, v) {
                count_value = true;
                continue;
            }
            let known = match reader.as_str() {
                "cat" => matches(&CAT_OPTION, v),
                "wc" => matches(&WC_OPTION, v),
                _ => matches(&HEAD_OPTION, v),
            };
            if reader == "tail" && matches(&PLUS_NUMBER, v) {
                result.targets.push(Target {
                    kind: Kind::Read,
                    raw,
                    path: value,
                    uncertain: None,
                    policy_only: true,
                    dirs: None,
                    position,
                });
                continue;
            }
            if known {
                continue;
            }
        }
        if options && reader == "tee" && value.as_deref().is_some_and(|v| matches(&TEE_OPTION, v)) {
            continue;
        }
        if options && value.as_deref().is_some_and(|v| v.starts_with('-')) {
            result.targets.push(Target {
                kind,
                raw,
                path: None,
                uncertain: Some(format!("unknown {reader} option")),
                policy_only: false,
                dirs: None,
                position,
            });
            continue;
        }
        if reader != "tee" {
            options = false;
        }
        if value.as_deref() != Some("/dev/null") {
            let dynamic = value
                .as_deref()
                .is_none_or(|v| v.is_empty() || v.starts_with('~'));
            result.targets.push(Target {
                kind,
                raw,
                path: value,
                uncertain: dynamic.then(|| "dynamic file target".to_owned()),
                policy_only: false,
                dirs: None,
                position,
            });
        }
    }
}
