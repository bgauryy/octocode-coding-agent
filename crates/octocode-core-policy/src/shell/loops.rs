//! Reads a `for` loop over plain words as the commands it runs once per word (`for c in a b; do rg x > t-$c.log; done`
//! is `{ rg x > t-a.log; rg x > t-b.log; }`), so every check that reads paths sees the files the loop names, not `$c`.
//! Ports `shell/loops.ts`.

use super::ast::{Ast, parse_bash, static_word};
use super::tables::TABLES;
use super::variables::is_name;
use tree_sitter::Node;

const MAX_WORDS: usize = 32;
const MAX_BYTES: usize = 64 * 1024;
const MAX_PASSES: usize = 4;

fn plain_word(word: &str) -> bool {
    !word.is_empty()
        && word
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "_./+:,@%-".contains(c))
}

/// Whether `name` is mentioned as a whole identifier in `text`.
fn mentions(text: &str, name: &str) -> bool {
    let bytes = text.as_bytes();
    let mut from = 0;
    while let Some(found) = text[from..].find(name) {
        let start = from + found;
        let end = start + name.len();
        let before =
            start > 0 && (bytes[start - 1].is_ascii_alphanumeric() || bytes[start - 1] == b'_');
        let after = end < bytes.len() && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_');
        if !before && !after {
            return true;
        }
        from = start + 1;
        if from >= text.len() {
            break;
        }
    }
    false
}

/// The `$name` / `${name}` uses in `body`, or `None` when another expansion names the variable.
fn uses<'t>(ast: Ast<'_>, body: Node<'t>, name: &str) -> Option<Vec<Node<'t>>> {
    let mut found = Vec::new();
    for node in ast.descendants(
        body,
        &["simple_expansion", "expansion", "arithmetic_expansion"],
    ) {
        let text = ast.text(node);
        if !mentions(text, name) {
            continue;
        }
        if node.kind() == "arithmetic_expansion" {
            return None;
        }
        if text != format!("${name}") && text != format!("${{{name}}}") {
            return None;
        }
        found.push(node);
    }
    Some(found)
}

fn body_for(src: &str, from: usize, to: usize, uses: &[Node<'_>], value: &str) -> String {
    let mut text = String::new();
    let mut at = from;
    for node in uses {
        text.push_str(src.get(at..node.start_byte()).unwrap_or(""));
        text.push_str(value);
        at = node.end_byte();
    }
    text.push_str(src.get(at..to).unwrap_or(""));
    text
}

/// The block that replaces `loop_node`, or `None` when the loop stays as written.
fn unrolled(ast: Ast<'_>, loop_node: Node<'_>) -> Option<String> {
    let name = ast.text(loop_node.child_by_field_name("variable")?);
    let group = loop_node.child_by_field_name("body")?;
    if !is_name(name) {
        return None;
    }
    let mut words: Vec<String> = Vec::new();
    for value in ast.fields(loop_node, "value") {
        words.push(static_word(ast, value)?);
    }
    if words.is_empty() || words.len() > MAX_WORDS || words.iter().any(|w| !plain_word(w)) {
        return None;
    }
    let children = ast.children(group);
    let open = children.iter().find(|c| c.kind() == "do")?;
    let close = children.iter().find(|c| c.kind() == "done")?;
    if !ast
        .descendants(
            group,
            &[
                "variable_assignment",
                "declaration_command",
                "unset_command",
                "heredoc_redirect",
            ],
        )
        .is_empty()
    {
        return None;
    }
    for command in ast.descendants(group, &["command"]) {
        let program = command
            .child_by_field_name("name")
            .and_then(|n| static_word(ast, n))
            .unwrap_or_default();
        if TABLES.sets_variables.contains(&program) {
            return None;
        }
    }
    for inner in ast.descendants(group, &["for_statement", "c_style_for_statement"]) {
        if inner
            .child_by_field_name("variable")
            .is_some_and(|v| ast.text(v) == name)
        {
            return None;
        }
    }
    let named = uses(ast, group, name)?;
    let copies: Vec<String> = words
        .iter()
        .map(|word| body_for(ast.src, open.end_byte(), close.start_byte(), &named, word))
        .collect();
    Some(format!("{{ {}\n}}", copies.join("\n")))
}

fn pass(source: &str) -> Option<String> {
    parse_bash(source, |ast, root| {
        let mut edits: Vec<(usize, usize, String)> = Vec::new();
        for loop_node in ast.descendants(root, &["for_statement"]) {
            // The innermost loops first: an outer loop's variable is substituted on the next pass.
            if ast
                .descendants(loop_node, &["for_statement"])
                .iter()
                .any(|inner| inner.id() != loop_node.id())
            {
                continue;
            }
            if let Some(text) = unrolled(ast, loop_node) {
                edits.push((loop_node.start_byte(), loop_node.end_byte(), text));
            }
        }
        if edits.is_empty() {
            return None;
        }
        edits.sort_by_key(|edit| edit.0);
        let mut out = String::new();
        let mut at = 0;
        for (start, end, text) in edits {
            out.push_str(source.get(at..start).unwrap_or(""));
            out.push_str(&text);
            at = end;
        }
        out.push_str(source.get(at..).unwrap_or(""));
        (out.len() <= MAX_BYTES).then_some(out)
    })
    .flatten()
}

/// `source` with its plain `for` loops written out; `source` itself when it has none, or none can be.
pub(crate) fn unroll_loops(source: &str) -> String {
    let has_for = source
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .any(|word| word == "for");
    if !has_for || !source.contains('$') {
        return source.to_owned();
    }
    let mut current = source.to_owned();
    for _ in 0..MAX_PASSES {
        match pass(&current) {
            Some(next) => current = next,
            None => break,
        }
    }
    current
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_plain_loop_is_written_out_per_word() {
        let out = unroll_loops("for c in a b; do rg x > t-$c.log; done");
        assert!(out.contains("t-a.log") && out.contains("t-b.log"), "{out}");
        assert_eq!(unroll_loops("echo hi"), "echo hi");
        let kept = unroll_loops("for c in $(ls); do echo $c; done");
        assert!(kept.contains("$(ls)"), "{kept}");
    }
}
