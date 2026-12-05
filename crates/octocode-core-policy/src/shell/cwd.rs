//! Where each part of a parsed command runs, relative to the command's own working directory, for the shapes where a
//! `cd` can be followed. Ports `bash-cwd.ts`.

use super::ast::Ast;
use regex::Regex;
use std::collections::HashMap;
use std::sync::LazyLock;
use tree_sitter::Node;

/// The directory prefixes a part may run in (`""` is the starting directory), or `None` when none can be named.
pub(crate) type Dirs = Option<Vec<String>>;

/// `BashFileTarget.uncertain` for a relative target that follows a `cd`.
pub(crate) const RELATIVE_AFTER_CD: &str = "relative target follows cd";

const MAX_DIRS: usize = 8;
const MAX_DEPTH: usize = 128;

/// Whether `operand` of `cd` names the same directory for the shell and for a path check.
pub(crate) fn followable_cd_target(operand: &str) -> bool {
    (operand == "."
        || operand == "~"
        || operand.starts_with('/')
        || operand.starts_with("./")
        || operand.starts_with("~/"))
        && !operand.split('/').any(|part| part == "..")
}

static BARE_CD: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"(^|&&|;|\n|\()(\s*)cd\s+([A-Za-z0-9_])").ok());

/// The command with each plain `cd name` spelled `cd ./name`.
pub(crate) fn following_bare_cd(command: &str) -> String {
    if super::environment::cd_path_set() || command.contains("CDPATH") {
        return command.to_owned();
    }
    match BARE_CD.as_ref() {
        Some(re) => re.replace_all(command, "${1}${2}cd ./${3}").into_owned(),
        None => command.to_owned(),
    }
}

static UNJOINED_CD: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r#"(^|&&|;|\n|\()(\s*cd\s+[^\s;&|()<>$`'"\\]+)[ \t]*(?:;|\n)[ \t]*"#).ok()
});

/// The command with each `cd <plain word>` that ends in `;` or a newline joined to what follows by `&&` instead, so a
/// failed `cd` stops the command (`joiningCd`). The rewrite is a suggestion for a refusal: the caller checks it.
pub(crate) fn joining_cd(command: &str) -> String {
    match UNJOINED_CD.as_ref() {
        Some(re) => re.replace_all(command, "${1}${2} && ").into_owned(),
        None => command.to_owned(),
    }
}

/// `file` as seen from a prefix: absolute paths and `~` forms keep their spelling.
pub(crate) fn under_directory(dir: &str, file: &str) -> String {
    let drive = {
        let mut chars = file.chars();
        chars.next().is_some_and(|c| c.is_ascii_alphabetic())
            && chars.next() == Some(':')
            && matches!(chars.next(), Some('\\' | '/'))
    };
    if dir.is_empty() || file.starts_with('/') || file.starts_with('~') || drive {
        return file.to_owned();
    }
    if dir.ends_with('/') {
        format!("{dir}{file}")
    } else {
        format!("{dir}/{file}")
    }
}

fn capped(dirs: Vec<String>) -> Dirs {
    let mut all: Vec<String> = Vec::new();
    for dir in dirs {
        if !all.contains(&dir) {
            all.push(dir);
        }
    }
    (all.len() <= MAX_DIRS).then_some(all)
}

fn union(a: &Dirs, b: &Dirs) -> Dirs {
    match (a, b) {
        (Some(a), Some(b)) => capped(a.iter().chain(b.iter()).cloned().collect()),
        _ => None,
    }
}

/// `$HOME/x` as the `~` path a check expands; `None` for anything else.
fn home_variable(text: &str) -> Option<String> {
    let plain = text.replace('"', "");
    let rest = plain
        .strip_prefix("$HOME")
        .or_else(|| plain.strip_prefix("${HOME}"))?;
    if rest.is_empty() {
        return Some("~".to_owned());
    }
    (rest.starts_with('/') && !rest.chars().any(|c| "$`*?[\\'{}".contains(c)))
        .then(|| format!("~{rest}"))
}

/// The directory command (`cd`, `pushd`, `popd`) a parsed command node runs and its operands.
pub(crate) fn directory_command<'t>(
    ast: Ast<'_>,
    node: Node<'t>,
    word: &dyn Fn(Node<'t>) -> Option<String>,
) -> Option<(String, Vec<Node<'t>>)> {
    if node.kind() != "command" {
        return None;
    }
    let mut program = node.child_by_field_name("name").and_then(word);
    let mut words = ast.fields(node, "argument").into_iter();
    while let Some(current) = program.clone() {
        if !matches!(current.as_str(), "builtin" | "command") {
            break;
        }
        let mut next = words.next();
        let mut option = next.and_then(word);
        while current == "command" && option.as_deref().is_some_and(|o| o.starts_with('-')) {
            if option.as_deref().is_some_and(|o| o.contains(['v', 'V'])) {
                return None;
            }
            next = words.next();
            option = next.and_then(word);
        }
        program = option;
    }
    let program = program?;
    matches!(program.as_str(), "cd" | "pushd" | "popd").then(|| (program, words.collect()))
}

#[derive(Clone)]
struct Step {
    success: Dirs,
    after: Dirs,
}

struct Walker<'a, 't> {
    ast: Ast<'a>,
    word: &'a dyn Fn(Node<'t>) -> Option<String>,
    states: HashMap<usize, Dirs>,
    any_move: bool,
}

impl<'a, 't> Walker<'a, 't> {
    fn is_move(&self, node: Node<'t>) -> bool {
        directory_command(self.ast, node, self.word).is_some()
    }

    fn contains_move(&self, node: Node<'t>) -> bool {
        self.is_move(node)
            || self
                .ast
                .descendants(node, &["command"])
                .into_iter()
                .any(|command| self.is_move(command))
    }

    fn target(&self, node: Node<'t>) -> Option<String> {
        let (name, operands) = directory_command(self.ast, node, self.word)?;
        if !matches!(name.as_str(), "cd" | "pushd") {
            return None;
        }
        if self
            .ast
            .named(node)
            .iter()
            .any(|child| child.kind() == "variable_assignment")
        {
            return None;
        }
        let [operand] = operands.as_slice() else {
            return None;
        };
        let value = (self.word)(*operand).or_else(|| home_variable(self.ast.text(*operand)))?;
        followable_cd_target(&value).then_some(value)
    }

    fn sequence(&mut self, children: &[Node<'t>], start: Dirs, depth: usize) -> Dirs {
        let mut current = start;
        for (index, child) in children.iter().enumerate() {
            if !child.is_named() {
                continue;
            }
            let step = self.walk(*child, current.clone(), depth);
            if children
                .get(index + 1)
                .is_none_or(|next| next.kind() != "&")
            {
                current = step.after;
            }
        }
        current
    }

    fn walk(&mut self, node: Node<'t>, dirs: Dirs, depth: usize) -> Step {
        self.states.insert(node.id(), dirs.clone());
        let unknown = Step {
            success: None,
            after: None,
        };
        let Some(current) = dirs.clone() else {
            self.states.insert(node.id(), None);
            return unknown;
        };
        if depth > MAX_DEPTH {
            self.states.insert(node.id(), None);
            return unknown;
        }
        let unchanged = Step {
            success: dirs.clone(),
            after: dirs.clone(),
        };
        match node.kind() {
            "command" => {
                if !self.is_move(node) {
                    if self.contains_move(node) {
                        self.states.insert(node.id(), None);
                    }
                    return unchanged;
                }
                let success = self.target(node).and_then(|to| {
                    capped(
                        current
                            .iter()
                            .map(|dir| under_directory(dir, &to))
                            .collect(),
                    )
                });
                let after = union(&dirs, &success);
                return Step { success, after };
            }
            "redirected_statement" => {
                return match node.child_by_field_name("body") {
                    Some(body) => self.walk(body, dirs, depth + 1),
                    None => unchanged,
                };
            }
            "list" => {
                let operator = self.ast.operator(node);
                let left = self.ast.first_named(node);
                let right = self.ast.last_named(node);
                if operator.as_deref() == Some("&&")
                    && let (Some(left), Some(right)) = (left, right)
                {
                    let first = self.walk(left, dirs, depth + 1);
                    let second = self.walk(right, first.success.clone(), depth + 1);
                    return Step {
                        success: second.success.clone(),
                        after: union(&first.after, &second.after),
                    };
                }
                if operator.as_deref() == Some("||")
                    && let (Some(left), Some(right)) = (left, right)
                    && !self.contains_move(node)
                {
                    self.walk(left, dirs.clone(), depth + 1);
                    self.walk(right, dirs, depth + 1);
                    return unchanged;
                }
            }
            "subshell" => {
                let children = self.ast.children(node);
                self.sequence(&children, dirs, depth + 1);
                return unchanged;
            }
            "pipeline" => {
                for stage in self.ast.named(node) {
                    self.walk(stage, dirs.clone(), depth + 1);
                }
                return unchanged;
            }
            "function_definition" => {
                if self.any_move {
                    self.states.insert(node.id(), None);
                }
                if !self.contains_move(node) {
                    return unchanged;
                }
            }
            _ => {
                if !self.contains_move(node) {
                    return unchanged;
                }
            }
        }
        self.states.insert(node.id(), None);
        unknown
    }
}

/// The state of every node that starts a part of `root`; a node that is not a key runs where its nearest keyed
/// ancestor does; a key with `None` is a part whose directory is unknown.
pub(crate) fn directory_states<'t>(
    ast: Ast<'_>,
    root: Node<'t>,
    word: &dyn Fn(Node<'t>) -> Option<String>,
) -> HashMap<usize, Dirs> {
    let mut walker = Walker {
        ast,
        word,
        states: HashMap::new(),
        any_move: false,
    };
    walker.any_move = walker.contains_move(root);
    walker.states.insert(root.id(), Some(vec![String::new()]));
    let children = ast.children(root);
    walker.sequence(&children, Some(vec![String::new()]), 0);
    walker.states
}

/// The state of `node`: its own entry, else its nearest keyed ancestor's.
pub(crate) fn directories_at<'t>(
    ast: Ast<'_>,
    states: &HashMap<usize, Dirs>,
    node: Option<Node<'t>>,
) -> Dirs {
    let mut at = node;
    while let Some(current) = at {
        if current.kind() == "file_redirect"
            && let Some(parent) = current.parent()
            && parent.kind() == "redirected_statement"
        {
            let mut body = parent.child_by_field_name("body");
            while let Some(inner) = body
                && inner.kind() == "list"
            {
                body = ast.last_named(inner);
            }
            return directories_at(ast, states, body.or(Some(parent)));
        }
        if let Some(state) = states.get(&current.id()) {
            return state.clone();
        }
        at = current.parent();
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bare_cd_name_is_followed_as_a_relative_directory() {
        assert_eq!(following_bare_cd("cd a && rg x"), "cd ./a && rg x");
        assert_eq!(following_bare_cd("echo hi"), "echo hi");
    }

    #[test]
    fn paths_keep_their_spelling_under_a_prefix() {
        assert_eq!(under_directory("sub", "f"), "sub/f");
        assert_eq!(under_directory("sub", "/abs"), "/abs");
        assert_eq!(under_directory("", "f"), "f");
    }
}
