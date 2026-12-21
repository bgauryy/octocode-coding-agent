//! A bash syntax tree (tree-sitter with the `tree-sitter-bash` grammar) and the helpers every reader of it shares:
//! parsing under size, depth and time limits, node access and static words. It is the only bash parser; TypeScript reads
//! its facts through the addon (`shell/api.rs`).

use super::words::ansi_c;
use std::cell::RefCell;
use std::time::{Duration, Instant};
use tree_sitter::{Node, Parser, Tree};

/// A command line over this many bytes is not parsed (`MAX_BYTES`).
pub(crate) const MAX_BYTES: usize = 128 * 1024;
/// Wall-clock budget for one parse so pathological input cannot stall the thread.
const PARSE_BUDGETS: [Duration; 1] = [Duration::from_millis(100)];

thread_local! {
    static BASH_PARSER: RefCell<Option<Parser>> = const { RefCell::new(None) };
}

fn take_bash_parser() -> Option<Parser> {
    if let Some(mut parser) = BASH_PARSER.with(|cell| cell.borrow_mut().take()) {
        parser.reset();
        return Some(parser);
    }
    let mut parser = Parser::new();
    parser
        .set_language(&tree_sitter_bash::LANGUAGE.into())
        .ok()?;
    Some(parser)
}

fn put_bash_parser(mut parser: Parser) {
    parser.reset();
    BASH_PARSER.with(|cell| {
        let mut slot = cell.borrow_mut();
        if slot.is_none() {
            *slot = Some(parser);
        }
    });
}

/// The source text a tree was parsed from, with node access.
#[derive(Clone, Copy)]
pub(crate) struct Ast<'a> {
    pub(crate) src: &'a str,
}

// The methods read the tree only; they hang on the handle so a reader holds one value for both source and tree.
#[allow(clippy::unused_self)]
impl<'a> Ast<'a> {
    pub(crate) fn text(self, node: Node<'_>) -> &'a str {
        self.src
            .get(node.start_byte()..node.end_byte())
            .unwrap_or("")
    }

    pub(crate) fn children<'t>(self, node: Node<'t>) -> Vec<Node<'t>> {
        let mut cursor = node.walk();
        node.children(&mut cursor).collect()
    }

    pub(crate) fn named<'t>(self, node: Node<'t>) -> Vec<Node<'t>> {
        let mut cursor = node.walk();
        node.named_children(&mut cursor).collect()
    }

    pub(crate) fn fields<'t>(self, node: Node<'t>, name: &str) -> Vec<Node<'t>> {
        let mut cursor = node.walk();
        node.children_by_field_name(name, &mut cursor).collect()
    }

    pub(crate) fn first_named<'t>(self, node: Node<'t>) -> Option<Node<'t>> {
        node.named_child(0)
    }

    pub(crate) fn last_named<'t>(self, node: Node<'t>) -> Option<Node<'t>> {
        let count = u32::try_from(node.named_child_count()).ok()?;
        node.named_child(count.checked_sub(1)?)
    }

    /// The nodes of `kinds` in `node` (itself included), in document order.
    pub(crate) fn descendants<'t>(self, node: Node<'t>, kinds: &[&str]) -> Vec<Node<'t>> {
        let mut found = Vec::new();
        let mut pending = vec![node];
        while let Some(current) = pending.pop() {
            if kinds.contains(&current.kind()) {
                found.push(current);
            }
            let mut cursor = current.walk();
            let mut kids: Vec<Node<'t>> = current.children(&mut cursor).collect();
            kids.reverse();
            pending.extend(kids);
        }
        found
    }

    /// The first anonymous child's kind (the operator of a list or redirect).
    pub(crate) fn operator(self, node: Node<'_>) -> Option<String> {
        self.children(node)
            .into_iter()
            .find(|child| !child.is_named())
            .map(|child| child.kind().to_owned())
    }
}

/// The grammar's `ERROR` for the `<<` of a here-string it misread (`cat > f <<< hi`).
pub(crate) fn herestring_error(ast: Ast<'_>, node: Node<'_>) -> bool {
    let Some(next) = node.next_sibling() else {
        return false;
    };
    node.is_error()
        && ast.text(node) == "<<"
        && next.start_byte() == node.end_byte()
        && ast.text(next).starts_with('<')
        && node
            .parent()
            .is_some_and(|parent| matches!(parent.kind(), "redirected_statement" | "file_redirect"))
}

/// Whether a `file_redirect` is a here-string the grammar misread: it follows the misread `<<`, or holds it.
pub(crate) fn misread_herestring(ast: Ast<'_>, redirect: Node<'_>) -> bool {
    if redirect.kind() != "file_redirect" {
        return false;
    }
    if let Some(before) = redirect.prev_sibling()
        && before.end_byte() == redirect.start_byte()
        && herestring_error(ast, before)
    {
        return true;
    }
    ast.children(redirect)
        .into_iter()
        .any(|child| herestring_error(ast, child))
}

/// Whether every error or missing node under `root` is a misread here-string operator.
pub(crate) fn only_misread_herestrings(ast: Ast<'_>, root: Node<'_>) -> bool {
    if !root.has_error() {
        return true;
    }
    let mut pending = vec![root];
    while let Some(node) = pending.pop() {
        if node.is_missing() {
            return false;
        }
        if node.is_error() {
            if !herestring_error(ast, node) {
                return false;
            }
            continue;
        }
        if !node.has_error() {
            continue;
        }
        pending.extend(ast.children(node));
    }
    true
}

fn parse_in_time(source: &str) -> Option<Tree> {
    parse_within(source, &PARSE_BUDGETS)
}

/// The parse, retried once per budget; none when every budget runs out first.
fn parse_within(source: &str, budgets: &[Duration]) -> Option<Tree> {
    let mut parser = take_bash_parser()?;
    let bytes = source.as_bytes();
    let mut parsed = None;
    for &budget in budgets {
        let deadline = Instant::now() + budget;
        let mut progress = |_: &tree_sitter::ParseState| {
            if Instant::now() > deadline {
                std::ops::ControlFlow::Break(())
            } else {
                std::ops::ControlFlow::Continue(())
            }
        };
        let options = tree_sitter::ParseOptions::new().progress_callback(&mut progress);
        let tree = parser.parse_with_options(
            &mut |at, _| bytes.get(at..).unwrap_or(&[]),
            None,
            Some(options),
        );
        if tree.is_some() {
            parsed = tree;
            break;
        }
        parser.reset();
    }
    put_bash_parser(parser);
    parsed
}

/// Parses `source` and hands the root to `read`; `None` when the source is over the size limit, parsing exceeds its
/// time budget or the tree has an error or a missing node other than a misread here-string.
pub(crate) fn parse_bash<T>(source: &str, read: impl FnOnce(Ast<'_>, Node<'_>) -> T) -> Option<T> {
    if source.len() > MAX_BYTES {
        return None;
    }
    let tree = parse_in_time(source)?;
    let ast = Ast { src: source };
    let root = tree.root_node();
    only_misread_herestrings(ast, root).then(|| read(ast, root))
}

/// The tree itself, for a reader that needs to keep it across calls (`syntax::parse_syntax`).
pub(crate) fn parse_tree(source: &str) -> Option<Tree> {
    if source.len() > MAX_BYTES {
        return None;
    }
    let tree = parse_in_time(source)?;
    let ast = Ast { src: source };
    only_misread_herestrings(ast, tree.root_node()).then_some(tree)
}

/// A `$"…"` string, which bash translates through the locale's catalog at run time.
pub(crate) fn translated_string(node: Node<'_>) -> bool {
    node.kind() == "string"
        && node.prev_sibling().is_some_and(|before| {
            !before.is_named() && before.kind() == "$" && before.end_byte() == node.start_byte()
        })
}

/// `(?<!\\)[chars]` somewhere in `text`.
pub(crate) fn has_unescaped(text: &str, chars: &str) -> bool {
    let mut previous = '\0';
    for c in text.chars() {
        if chars.contains(c) && previous != '\\' {
            return true;
        }
        previous = c;
    }
    false
}

/// `(?<!\\)\{[^{}]*(?:,|\.\.)[^{}]*\}`: a brace expansion that makes several words.
pub(crate) fn has_brace_expansion(text: &str) -> bool {
    let chars: Vec<char> = text.chars().collect();
    for (at, c) in chars.iter().enumerate() {
        if *c != '{' || (at > 0 && chars[at - 1] == '\\') {
            continue;
        }
        let mut end = at + 1;
        while end < chars.len() && chars[end] != '{' && chars[end] != '}' {
            end += 1;
        }
        if chars.get(end) == Some(&'}') {
            let inner: String = chars[at + 1..end].iter().collect();
            if inner.contains(',') || inner.contains("..") {
                return true;
            }
        }
    }
    false
}

/// `(?:^|=)~(?![/:]|$)`: a tilde before a name or after `=`.
fn has_user_tilde(text: &str) -> bool {
    let chars: Vec<char> = text.chars().collect();
    chars.iter().enumerate().any(|(at, c)| {
        *c == '~'
            && (at == 0 || chars[at - 1] == '=')
            && chars
                .get(at + 1)
                .is_some_and(|next| !matches!(next, '/' | ':'))
    })
}

/// `text.replace(/\\(?:\r?\n|(.))/gs, (_, escaped) => escaped ?? "")`.
fn unescape_word(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::new();
    let mut at = 0;
    while at < chars.len() {
        if chars[at] == '\\' && at + 1 < chars.len() {
            if chars[at + 1] == '\n' {
                at += 2;
                continue;
            }
            if chars[at + 1] == '\r' && chars.get(at + 2) == Some(&'\n') {
                at += 3;
                continue;
            }
            out.push(chars[at + 1]);
            at += 2;
            continue;
        }
        out.push(chars[at]);
        at += 1;
    }
    out
}

/// `text.replace(/\\([$`"\\]|\r?\n)/g, …)`: the escapes that mean something inside double quotes.
pub(crate) fn unescape_double(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::new();
    let mut at = 0;
    while at < chars.len() {
        if chars[at] == '\\' {
            match chars.get(at + 1) {
                Some('$' | '`' | '"' | '\\') => {
                    out.push(chars[at + 1]);
                    at += 2;
                    continue;
                }
                Some('\n') => {
                    at += 2;
                    continue;
                }
                Some('\r') if chars.get(at + 2) == Some(&'\n') => {
                    at += 3;
                    continue;
                }
                _ => {}
            }
        }
        out.push(chars[at]);
        at += 1;
    }
    out
}

fn strip_ends(text: &str, head: usize) -> &str {
    text.get(head..text.len().saturating_sub(1)).unwrap_or("")
}

/// The value of a word node that spells it out (no expansion), or `None`.
pub(crate) fn static_word(ast: Ast<'_>, node: Node<'_>) -> Option<String> {
    if translated_string(node) {
        return None;
    }
    let text = ast.text(node);
    match node.kind() {
        "command_name" => {
            let named = ast.named(node);
            (named.len() == 1)
                .then(|| static_word(ast, named[0]))
                .flatten()
        }
        "raw_string" => Some(strip_ends(text, 1).to_owned()),
        "ansi_c_string" => ansi_c(strip_ends(text, 2)),
        "word" | "number" => {
            if has_unescaped(text, "$`*?[") || has_brace_expansion(text) || has_user_tilde(text) {
                return None;
            }
            Some(unescape_word(text))
        }
        "string" => {
            if ast
                .named(node)
                .iter()
                .any(|child| !matches!(child.kind(), "string_content" | "escape_sequence"))
            {
                return None;
            }
            Some(unescape_double(strip_ends(text, 1)))
        }
        "concatenation" => {
            if has_brace_expansion(text) {
                return None;
            }
            let mut joined = String::new();
            for child in ast.named(node) {
                joined.push_str(&static_word(ast, child)?);
            }
            Some(joined)
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A parse that outlasts every budget gives up instead of hanging; the same input parses with a real budget.
    #[test]
    fn a_parse_past_its_time_budget_gives_up() {
        let long = vec!["echo $(echo \"$(cat a)\")"; 4000].join("; ");
        let started = Instant::now();
        assert!(parse_within(&long, &[Duration::ZERO, Duration::ZERO]).is_none());
        assert!(started.elapsed() < Duration::from_millis(500));
        assert!(parse_within(&long, &[Duration::from_secs(30)]).is_some());
        // A first budget that runs out is retried with the next, so a busy machine still gets a parse.
        assert!(parse_within(&long, &[Duration::ZERO, Duration::from_secs(30)]).is_some());
    }

    fn word_of(source: &str) -> Option<String> {
        parse_bash(source, |ast, root| {
            let command = ast.descendants(root, &["command"]).into_iter().next()?;
            let name = command.child_by_field_name("name")?;
            static_word(ast, name)
        })
        .flatten()
    }

    #[test]
    fn spells_quoted_and_escaped_words() {
        assert_eq!(word_of("cat a").as_deref(), Some("cat"));
        assert_eq!(word_of("'ca't a").as_deref(), Some("cat"));
        assert_eq!(word_of("c\\at a").as_deref(), Some("cat"));
        assert_eq!(word_of("\"$X\" a"), None);
        assert_eq!(word_of("$'\\x63at' a").as_deref(), Some("cat"));
    }

    #[test]
    fn a_syntax_error_is_not_a_parse() {
        assert!(parse_bash("if then", |_, _| ()).is_none());
        assert!(parse_bash("cat > f <<< hi", |_, _| ()).is_some());
    }
}
