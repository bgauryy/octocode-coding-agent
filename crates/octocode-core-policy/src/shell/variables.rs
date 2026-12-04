//! Variables a command line gives a plain literal before using them (`D=/abs/scratch; echo x > $D/a.log`), so a write
//! target spelled through one names a known path. Ports `bash-variables.ts`.

use super::ast::{Ast, has_brace_expansion, unescape_double};
use super::tables::TABLES;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use tree_sitter::Node;

/// A variable's literal value and where its assignment ends: only a use after that sees it.
pub(crate) type LiteralVariables = HashMap<String, (String, usize)>;

fn plain_value(value: &str) -> bool {
    !value.is_empty()
        && value
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || "_./+:,@%=-".contains(c))
}

pub(crate) fn is_name(name: &str) -> bool {
    let mut chars = name.chars();
    chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Whether `node` runs every time the line reaches its place in the top-level sequence.
fn unconditional(ast: Ast<'_>, node: Node<'_>) -> bool {
    let mut at = node;
    while let Some(parent) = at.parent() {
        if at.next_sibling().is_some_and(|next| next.kind() == "&") {
            return false;
        }
        if parent.kind() == "program" {
            return true;
        }
        if parent.kind() == "redirected_statement"
            && parent
                .child_by_field_name("body")
                .is_some_and(|body| body.id() == at.id())
        {
            at = parent;
            continue;
        }
        if parent.kind() != "list" {
            return false;
        }
        if ast.operator(parent).as_deref() == Some("||")
            && ast
                .first_named(parent)
                .is_none_or(|first| first.id() != at.id())
        {
            return false;
        }
        at = parent;
    }
    false
}

/// The `[A-Za-z_]\w*` names in `text`.
pub(crate) fn names_in(text: &str) -> Vec<String> {
    let mut found = Vec::new();
    let mut current = String::new();
    for c in text.chars() {
        if c.is_ascii_alphanumeric() || c == '_' {
            current.push(c);
        } else {
            flush_name(&mut current, &mut found);
        }
    }
    flush_name(&mut current, &mut found);
    found
}

fn flush_name(current: &mut String, found: &mut Vec<String>) {
    if current.is_empty() {
        return;
    }
    // `[A-Za-z_]\w*` inside a longer run starts at its first letter or underscore: `1ab` holds `ab`.
    let trimmed = current.trim_start_matches(|c: char| c.is_ascii_digit());
    if !trimmed.is_empty() {
        found.push(trimmed.to_owned());
    }
    current.clear();
}

/// The variables of `root` that hold one known literal wherever they are used after their assignment.
pub(crate) fn literal_variables<'t>(
    ast: Ast<'_>,
    root: Node<'t>,
    word: &dyn Fn(Node<'t>) -> Option<String>,
) -> LiteralVariables {
    let mut found = LiteralVariables::new();
    if !ast.text(root).contains('$') {
        return found;
    }
    if !ast
        .descendants(root, &["declaration_command", "unset_command"])
        .is_empty()
    {
        return found;
    }
    for command in ast.descendants(root, &["command"]) {
        if let Some(name) = command.child_by_field_name("name")
            && word(name).is_some_and(|w| TABLES.sets_variables.contains(&w))
        {
            return found;
        }
    }
    let mut blocked: BTreeSet<String> = BTreeSet::new();
    for node in ast.descendants(root, &["for_statement"]) {
        if let Some(variable) = node.child_by_field_name("variable") {
            blocked.insert(ast.text(variable).to_owned());
        }
    }
    for node in ast.descendants(
        root,
        &[
            "arithmetic_expansion",
            "c_style_for_statement",
            "test_command",
        ],
    ) {
        if node.kind() != "test_command" || ast.text(node).starts_with("((") {
            blocked.extend(names_in(ast.text(node)));
        }
    }
    for node in ast.descendants(root, &["expansion"]) {
        let text = ast.text(node);
        if let Some(rest) = text.strip_prefix("${") {
            let name: String = rest
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                .collect();
            let after = &rest[name.len()..];
            if is_name(&name) && (after.starts_with('=') || after.starts_with(":=")) {
                blocked.insert(name);
            }
        }
    }
    let mut assignments: BTreeMap<String, Vec<Node<'t>>> = BTreeMap::new();
    for assignment in ast.descendants(root, &["variable_assignment"]) {
        if let Some(name) = assignment.child_by_field_name("name") {
            let name = ast.text(name);
            if !name.is_empty() {
                assignments
                    .entry(name.to_owned())
                    .or_default()
                    .push(assignment);
            }
        }
    }
    for (name, list) in &assignments {
        let [assignment] = list.as_slice() else {
            continue;
        };
        if blocked.contains(name) || !is_name(name) || ast.text(*assignment).contains("+=") {
            continue;
        }
        if !unconditional(ast, *assignment) {
            continue;
        }
        let value = assignment.child_by_field_name("value").and_then(word);
        if let Some(value) = value
            && plain_value(&value)
        {
            found.insert(name.clone(), (value, assignment.end_byte()));
        }
    }
    if !assignments.contains_key("HOME") && !blocked.contains("HOME") {
        found.insert("HOME".to_owned(), ("~".to_owned(), 0));
    }
    found
}

/// The value of `$NAME` or `${NAME}` at `node`, when `variables` knows it there.
fn expanded(ast: Ast<'_>, node: Node<'_>, variables: &LiteralVariables) -> Option<String> {
    let text = ast.text(node);
    let name = text
        .strip_prefix("${")
        .and_then(|rest| rest.strip_suffix('}'))
        .or_else(|| text.strip_prefix('$'))?;
    if !is_name(name) {
        return None;
    }
    let (value, end) = variables.get(name)?;
    (*end <= node.start_byte()).then(|| value.clone())
}

/// A word's value as `word` reads it, or, failing that, with each `$NAME`/`${NAME}` that `variables` knows replaced by
/// its literal; `None` when any other part is dynamic.
pub(crate) fn resolved_word<'t>(
    ast: Ast<'_>,
    node: Node<'t>,
    variables: &LiteralVariables,
    word: &dyn Fn(Node<'t>) -> Option<String>,
) -> Option<String> {
    let value = word(node);
    if value.is_some() || variables.is_empty() {
        return value;
    }
    match node.kind() {
        "simple_expansion" | "expansion" => expanded(ast, node, variables),
        "concatenation" => {
            if has_brace_expansion(ast.text(node)) {
                return None;
            }
            let mut joined = String::new();
            for child in ast.named(node) {
                joined.push_str(&resolved_word(ast, child, variables, word)?);
            }
            Some(joined)
        }
        "string" => {
            if node.prev_sibling().is_some_and(|before| {
                !before.is_named() && before.kind() == "$" && before.end_byte() == node.start_byte()
            }) {
                return None;
            }
            let text = ast.text(node);
            let mut out = String::new();
            let mut from = node.start_byte() + 1;
            for child in ast.named(node) {
                if matches!(child.kind(), "string_content" | "escape_sequence") {
                    continue;
                }
                let part = if matches!(child.kind(), "simple_expansion" | "expansion") {
                    expanded(ast, child, variables)
                } else {
                    None
                }?;
                let slice =
                    text.get(from - node.start_byte()..child.start_byte() - node.start_byte())?;
                out.push_str(&unescape_double(slice));
                out.push_str(&part);
                from = child.end_byte();
            }
            let tail = text.get(from - node.start_byte()..text.len().saturating_sub(1))?;
            out.push_str(&unescape_double(tail));
            Some(out)
        }
        _ => None,
    }
}
