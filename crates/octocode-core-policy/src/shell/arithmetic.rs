//! Bash evaluates a variable named in an arithmetic context as an arithmetic expression, and an array subscript inside
//! it is expanded, command substitution included; so `$((x))` with `x='a[$(cmd)]'` runs `cmd`. A name is safe only when
//! the line visibly gives it a number or arithmetic. Ports `shell/arithmetic.ts`.

use super::ast::Ast;
use crate::static_regex;
use regex::Regex;
use std::collections::BTreeSet;
use std::sync::LazyLock;
use tree_sitter::Node;

const SHELL_INTEGERS: [&str; 9] = [
    "RANDOM", "SRANDOM", "LINENO", "SECONDS", "BASHPID", "PPID", "UID", "EUID", "OPTIND",
];

static SETS_FROM_INPUT: LazyLock<Regex> = LazyLock::new(|| {
    static_regex(r"(?:^|[\s;&|(])(?:read|getopts|mapfile|readarray|printf\s+-v|source|\.)\s")
});
static SUBSTITUTIONS: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"\$\([^()]*\)|`[^`]*`"));
static NUMBERS: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"(?-u)\b[0-9]+#[A-Za-z0-9_@]+|\b[0-9][A-Za-z0-9_]*"));
static NUMERIC_COMMAND: LazyLock<Regex> = LazyLock::new(|| {
    static_regex(
        r#"^(?:date(?:\s+-u)?\s+(?:\+(?:%s|%N|%[0-9]N)+|'\+(?:%s|%N|%[0-9]N)+'|"\+(?:%s|%N|%[0-9]N)+")|nproc|id\s+-[ug]|wc\s+-[lcmw]+(?:\s+[A-Za-z0-9_./-]+|\s*<\s*(?:[A-Za-z0-9_./-]+|'[A-Za-z0-9_./-]+'|"(?:[A-Za-z0-9_./-]+|\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\}))"|\$(?:[A-Za-z_][A-Za-z0-9_]*|\{[A-Za-z_][A-Za-z0-9_]*\})))?)$"#,
    )
});
static ECHO_DIGITS: LazyLock<Regex> = LazyLock::new(|| static_regex(r"^echo [0-9]+$"));
static ASSIGNED: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"([A-Za-z_][A-Za-z0-9_]*)\s*(?:\+\+|--|[-+*/%]?=)"));
static PLAIN_VARIABLE: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"^[A-Za-z_][A-Za-z0-9_]*(?:\[(?:[0-9]+|[@*])\])?$"));
static DECLARE_INT: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"^(?:declare|typeset|local)\s+-[a-zA-Z]*i"));

fn is(re: &LazyLock<Regex>, text: &str) -> bool {
    re.is_match(text)
}

#[cfg(test)]
pub(crate) fn touch_static_regexes() {
    let _ = (
        &*SETS_FROM_INPUT,
        &*SUBSTITUTIONS,
        &*NUMBERS,
        &*NUMERIC_COMMAND,
        &*ECHO_DIGITS,
        &*ASSIGNED,
        &*PLAIN_VARIABLE,
        &*DECLARE_INT,
    );
}

fn without_substitutions(text: &str) -> String {
    let first = SUBSTITUTIONS.replace_all(text, " ");
    NUMBERS.replace_all(&first, " ").into_owned()
}

fn contexts(ast: Ast<'_>, root: Node<'_>) -> Vec<String> {
    let mut found = Vec::new();
    for node in ast.descendants(
        root,
        &[
            "arithmetic_expansion",
            "c_style_for_statement",
            "subscript",
            "test_command",
            "expansion",
            "command",
            "declaration_command",
        ],
    ) {
        let text = ast.text(node);
        match node.kind() {
            "arithmetic_expansion" => found.push(text.to_owned()),
            "c_style_for_statement" => {
                let from = text.find("((").unwrap_or(0);
                let to = text.find("))").map_or(text.len(), |at| at + 2);
                found.push(text.get(from..to.max(from)).unwrap_or("").to_owned());
            }
            "subscript" => found.push(
                node.child_by_field_name("index")
                    .map_or(String::new(), |n| ast.text(n).to_owned()),
            ),
            "test_command" => {
                if text.starts_with("((") {
                    found.push(text.to_owned());
                } else if text.starts_with("[[") {
                    for test in ast.descendants(node, &["binary_expression"]) {
                        let operator = test
                            .child_by_field_name("operator")
                            .map_or("", |n| ast.text(n));
                        if matches!(operator, "-eq" | "-ne" | "-lt" | "-le" | "-gt" | "-ge") {
                            let left = test.child_by_field_name("left").map_or("", |n| ast.text(n));
                            let right = test
                                .child_by_field_name("right")
                                .map_or("", |n| ast.text(n));
                            found.push(format!("{left} {right}"));
                        }
                    }
                }
            }
            "expansion" => {
                let body = text.get(2..text.len().saturating_sub(1)).unwrap_or("");
                if let Some(colon) = body.find(':')
                    && colon > 0
                {
                    let after = &body[colon + 1..];
                    if !after.starts_with(['-', '=', '?', '+']) {
                        found.push(after.to_owned());
                    }
                }
            }
            "command" => {
                if node
                    .child_by_field_name("name")
                    .is_some_and(|n| ast.text(n) == "let")
                {
                    found.push(text.get(3..).unwrap_or("").to_owned());
                }
            }
            _ => {
                if is(&DECLARE_INT, text) {
                    for assignment in ast.descendants(node, &["variable_assignment"]) {
                        found.push(
                            assignment
                                .child_by_field_name("value")
                                .map_or(String::new(), |n| ast.text(n).to_owned()),
                        );
                    }
                }
            }
        }
    }
    found
}

fn numeric_statement(ast: Ast<'_>, node: Option<Node<'_>>) -> bool {
    let mut last = node;
    if let Some(n) = last
        && n.kind() == "pipeline"
    {
        last = ast.last_named(n);
    }
    if let Some(n) = last
        && n.kind() == "redirected_statement"
    {
        last = n.child_by_field_name("body");
    }
    let Some(last) = last else {
        return false;
    };
    if last.kind() == "list" {
        return numeric_statement(ast, ast.first_named(last))
            && numeric_statement(ast, ast.last_named(last));
    }
    if last.kind() != "command" {
        return false;
    }
    let text = ast.text(last).trim();
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    is(&NUMERIC_COMMAND, &collapsed) || is(&ECHO_DIGITS, text)
}

fn numeric_substitution(ast: Ast<'_>, value: Node<'_>) -> bool {
    let substitution = if value.kind() == "string" && value.named_child_count() == 1 {
        ast.first_named(value)
    } else {
        Some(value)
    };
    substitution.is_some_and(|s| {
        s.kind() == "command_substitution"
            && s.named_child_count() == 1
            && numeric_statement(ast, ast.first_named(s))
    })
}

/// Whether an assignment's `value` is a number: a literal, arithmetic, or `$(…)` of a numeric command.
pub(crate) fn numeric_value(ast: Ast<'_>, value: Option<Node<'_>>) -> bool {
    value.is_some_and(|v| {
        matches!(v.kind(), "number" | "arithmetic_expansion") || numeric_substitution(ast, v)
    })
}

fn numeric_names(ast: Ast<'_>, root: Node<'_>) -> BTreeSet<String> {
    let mut numeric = BTreeSet::new();
    let mut other = BTreeSet::new();
    for assignment in ast.descendants(root, &["variable_assignment"]) {
        let Some(name) = assignment.child_by_field_name("name") else {
            continue;
        };
        let name = ast.text(name).to_owned();
        if name.is_empty() {
            continue;
        }
        if numeric_value(ast, assignment.child_by_field_name("value")) {
            numeric.insert(name);
        } else {
            other.insert(name);
        }
    }
    for node in ast.descendants(root, &["for_statement"]) {
        let Some(name) = node.child_by_field_name("variable") else {
            continue;
        };
        let name = ast.text(name).to_owned();
        if name.is_empty() {
            continue;
        }
        let values = ast.fields(node, "value");
        if !values.is_empty()
            && values.iter().all(|v| {
                v.kind() == "number" || {
                    let t = ast.text(*v);
                    !t.is_empty() && t.chars().all(|c| c.is_ascii_digit())
                }
            })
        {
            numeric.insert(name);
        } else {
            other.insert(name);
        }
    }
    for text in contexts(ast, root) {
        let cleaned = without_substitutions(&text);
        for caps in ASSIGNED.captures_iter(&cleaned) {
            if let Some(name) = caps.get(1) {
                // `[-+*/%]?=(?!=)`: an `==` comparison is not an assignment.
                let end = caps.get(0).map_or(0, |m| m.end());
                let whole = caps.get(0).map_or("", |m| m.as_str());
                if whole.ends_with('=') && cleaned[end..].starts_with('=') {
                    continue;
                }
                numeric.insert(name.as_str().to_owned());
            }
        }
    }
    for name in other {
        numeric.remove(&name);
    }
    numeric
}

/// The value of `text` as written when it expands nothing: a bare word, `'…'`, or `"…"` without `$`, backticks or
/// backslashes.
pub(crate) fn unquoted(text: &str) -> Option<String> {
    if let Some(inner) = text.strip_prefix('\'').and_then(|t| t.strip_suffix('\''))
        && !inner.contains('\'')
    {
        return Some(inner.to_owned());
    }
    if let Some(inner) = text.strip_prefix('"').and_then(|t| t.strip_suffix('"'))
        && !inner.chars().any(|c| matches!(c, '"' | '$' | '`' | '\\'))
    {
        return Some(inner.to_owned());
    }
    (!text
        .chars()
        .any(|c| matches!(c, '\'' | '"' | '$' | '`' | '\\') || super::words::js_space(c)))
    .then(|| text.to_owned())
}

/// The first `-v` operand of `[[ … ]]`, `[ … ]` or `test` that is not a plain variable name.
pub(crate) fn hidden_variable_test(ast: Ast<'_>, root: Node<'_>) -> Option<String> {
    for node in ast.descendants(root, &["unary_expression", "command"]) {
        let operand = if node.kind() == "unary_expression" {
            if node
                .child_by_field_name("operator")
                .is_none_or(|o| ast.text(o) != "-v")
            {
                continue;
            }
            ast.named(node)
                .into_iter()
                .find(|child| child.kind() != "test_operator")
                .map_or(String::new(), |n| ast.text(n).to_owned())
        } else {
            let name = node.child_by_field_name("name").map_or("", |n| ast.text(n));
            if name != "[" && name != "test" {
                continue;
            }
            let args: Vec<&str> = ast
                .fields(node, "argument")
                .into_iter()
                .map(|a| ast.text(a))
                .collect();
            let Some(at) = args.iter().position(|a| *a == "-v") else {
                continue;
            };
            args.get(at + 1).copied().unwrap_or("").to_owned()
        };
        if !is(&PLAIN_VARIABLE, &unquoted(&operand).unwrap_or_default()) {
            return Some(format!("-v {operand}"));
        }
    }
    None
}

/// The first arithmetic context of `root` that names a variable whose value this line does not show.
pub(crate) fn hidden_arithmetic(ast: Ast<'_>, root: Node<'_>) -> Option<String> {
    let found = contexts(ast, root);
    if found.is_empty() {
        return None;
    }
    let numeric = if is(&SETS_FROM_INPUT, ast.text(root)) {
        BTreeSet::new()
    } else {
        numeric_names(ast, root)
    };
    found.into_iter().find(|text| {
        super::variables::names_in(&without_substitutions(text))
            .iter()
            .any(|name| {
                !numeric.contains(name)
                    && !SHELL_INTEGERS.contains(&name.as_str())
                    && !(name.starts_with('0') && name[1..].starts_with(['x', 'X']))
            })
    })
}
