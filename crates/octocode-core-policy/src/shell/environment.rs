//! Why a variable a line sets may change which program a later command runs or what it loads. Ports
//! `shell/environment.ts` (`programSwap`, `environmentChange`, `settingRisk`, `envLookupSwap`).

use super::arithmetic::{hidden_variable_test, numeric_value};
use super::ast::Ast;
use super::git_programs::{git_variable, program_setting};
use super::tables::TABLES;
use super::words::{base, is_wrapper, leading_operands, option_width};
use crate::static_regex;
use regex::Regex;
use std::cell::RefCell;
use std::collections::BTreeSet;
use std::sync::LazyLock;
use tree_sitter::Node;

static LOCALE: LazyLock<Regex> = LazyLock::new(|| static_regex(r"^LC_[A-Z]+$"));
static PROGRAM_FACING: LazyLock<Regex> = LazyLock::new(|| {
    static_regex(r"PATH$|HOME$|DIR$|OPTIONS$|OPTS?$|LIB$|CONFIG|STARTUP|^(?:LD|DYLD|XDG|NODE|NPM|YARN|PYTHON|PERL5?|RUBY|JAVA|BUN|DENO|CARGO|RUST|GO|BASH|ZSH|SSH|GPG)_")
});
static LOCATION: LazyLock<Regex> = LazyLock::new(|| {
    static_regex(r"PATH$|DIR$|^(?:HOME|BASH_ENV|ENV|PWD|OLDPWD|IFS)$|^(?:LD|DYLD|XDG)_")
});
static EXPORTS: LazyLock<Regex> = LazyLock::new(|| static_regex(r"^-[a-zA-Z]*x"));
static ALIASES: LazyLock<Regex> = LazyLock::new(|| static_regex(r"^-[a-zA-Z]*n"));
static ASSIGNMENT: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"^([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?\+?="));
static DIGITS: LazyLock<Regex> = LazyLock::new(|| static_regex(r"^[^=]*=[0-9]+$"));
static ESCAPED_NAME: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"^[^=\s]*[\\$][^=\s]*="));
static UNSET_NAME: LazyLock<Regex> =
    LazyLock::new(|| static_regex(r"^([A-Za-z_][A-Za-z0-9_]*)(?:\[[0-9]+\])?$"));

fn is(re: &LazyLock<Regex>, text: &str) -> bool {
    re.is_match(text)
}

#[cfg(test)]
pub(crate) fn touch_static_regexes() {
    let _ = (
        &*LOCALE,
        &*PROGRAM_FACING,
        &*LOCATION,
        &*EXPORTS,
        &*ALIASES,
        &*ASSIGNMENT,
        &*DIGITS,
        &*ESCAPED_NAME,
        &*UNSET_NAME,
    );
}

fn data_name(name: &str) -> bool {
    TABLES.data_variables.contains(name) || is(&LOCALE, name)
}

/// The environment a command is read against, when the host names it (`with_environment`); the process's otherwise.
struct Environment {
    names: BTreeSet<String>,
    cd_path: bool,
}

thread_local! {
    static ENVIRONMENT: RefCell<Option<Environment>> = const { RefCell::new(None) };
}

/// Runs `read` with the environment of a question's host: the names it has set, and whether `CDPATH` is. The shell
/// reading asks the environment about both (`environment.ts`, `bash-cwd.ts`), and the host that asked may have a
/// different one than this process.
pub(crate) fn with_environment<T>(names: &[String], cd_path: bool, read: impl FnOnce() -> T) -> T {
    struct Restore(Option<Environment>);
    impl Drop for Restore {
        fn drop(&mut self) {
            ENVIRONMENT.with(|held| *held.borrow_mut() = self.0.take());
        }
    }
    let _restore = Restore(ENVIRONMENT.with(|held| {
        held.replace(Some(Environment {
            names: names.iter().cloned().collect(),
            cd_path,
        }))
    }));
    read()
}

/// Whether `CDPATH` is set to something: a bare `cd name` may then go elsewhere than `./name`.
pub(crate) fn cd_path_set() -> bool {
    ENVIRONMENT.with(|held| match &*held.borrow() {
        Some(environment) => environment.cd_path,
        None => std::env::var_os("CDPATH").is_some_and(|value| !value.is_empty()),
    })
}

fn in_environment(name: &str) -> bool {
    ENVIRONMENT.with(|held| match &*held.borrow() {
        Some(environment) => environment.names.contains(name),
        None => std::env::var_os(name).is_some(),
    })
}

/// Whether setting `name` may reach the shell's own reading or another program.
fn program_facing(name: &str) -> bool {
    !data_name(name)
        && (TABLES.shell_variables.contains(name)
            || is(&PROGRAM_FACING, name)
            || in_environment(name))
}

fn reaches(name: &str) -> String {
    format!(
        "`{name}` is a variable the shell or the programs after it read (`PATH`, `HOME`, `LD_PRELOAD`, `IFS`, or one already exported), so setting it may make a later command run another program; name a value of your own that is not in the environment"
    )
}

/// Why the assignment `text` (`NAME=value`, `NAME+=value`) may change what a later command runs.
pub(crate) fn setting_risk(text: &str, numeric: bool, program: Option<&str>) -> Option<String> {
    let name = ASSIGNMENT
        .captures(text)?
        .get(1)?
        .as_str()
        .to_owned();
    if git_variable(&name) {
        return program_setting(text);
    }
    if let Some(program) = program
        && TABLES.home_variables.contains(&name)
        && TABLES.home_safe_programs.contains(program)
    {
        return None;
    }
    if !program_facing(&name) || (numeric && !is(&LOCATION, &name)) {
        return None;
    }
    Some(reaches(&name))
}

/// `setting_risk` with the value read as a number when it is digits as written (`settingRisk`'s default).
pub(crate) fn setting_risk_as_written(text: &str, program: Option<&str>) -> Option<String> {
    setting_risk(text, is(&DIGITS, text), program)
}

fn export_risk(name: &str, text: &str, all_exports: bool) -> Option<String> {
    if git_variable(name) {
        return if text.contains('=') {
            program_setting(text)
        } else {
            program_setting(&format!("{name}=x"))
        };
    }
    if data_name(name) {
        return None;
    }
    if all_exports {
        return Some(format!(
            "`export {text}` hands the variable to every program after it"
        ));
    }
    if text.contains('=') {
        setting_risk_as_written(text, None)
    } else if program_facing(name) {
        Some(reaches(name))
    } else {
        None
    }
}

fn declaration_risk(ast: Ast<'_>, node: Node<'_>, all_exports: bool) -> Option<String> {
    let keyword = node.child(0).map_or("", |n| ast.text(n));
    let mut exported = keyword == "export";
    for child in ast.named(node) {
        let text = ast.text(child);
        if child.kind() == "word" && text.starts_with('-') {
            if is(&ALIASES, text) {
                return Some(format!(
                    "`{keyword} {text}` makes a name stand for another variable"
                ));
            }
            exported = exported || is(&EXPORTS, text);
            continue;
        }
        let name = match child.kind() {
            "variable_assignment" => child.child_by_field_name("name").map(|n| ast.text(n)),
            "variable_name" => Some(text),
            _ => None,
        };
        let Some(name) = name else {
            return Some(format!(
                "`{keyword} {text}` takes a word the line does not spell out"
            ));
        };
        if exported && let Some(because) = export_risk(name, text, all_exports) {
            return Some(because);
        }
    }
    None
}

/// Whether `root` exports a non-data variable: not a program swap on its own, yet not a pure reader line either.
pub(crate) fn non_data_export(ast: Ast<'_>, root: Node<'_>) -> bool {
    ast.descendants(root, &["declaration_command"])
        .into_iter()
        .any(|node| declaration_risk(ast, node, true).is_some())
}

fn unset_risk(ast: Ast<'_>, node: Node<'_>) -> Option<String> {
    let mut functions = false;
    for child in ast.named(node) {
        let text = ast.text(child);
        if child.kind() == "word" && text.starts_with('-') {
            functions = text.contains('f');
            continue;
        }
        if functions {
            continue;
        }
        let Some(name) = UNSET_NAME
            .captures(text)
            .and_then(|caps| caps.get(1))
            .map(|m| m.as_str().to_owned())
        else {
            return Some(format!(
                "`unset {text}` names a variable or subscript the line does not spell out"
            ));
        };
        if !git_variable(&name) && program_facing(&name) {
            return Some(reaches(&name));
        }
    }
    None
}

fn lookup_swap(option: &str) -> String {
    format!(
        "`env {option}` changes the path the program after it is looked up on, so it may run another program than the one named"
    )
}

fn unsets_path(value: Option<&str>) -> bool {
    value.is_none_or(|v| v == "PATH" || v.contains(['$', '`']))
}

/// Why an `env` option changes which program runs: `-P altpath`, or `-u PATH`.
pub(crate) fn env_lookup_swap(option: &str, next: Option<&str>) -> Option<String> {
    if option.starts_with("--") {
        let (name, value) = match option.split_once('=') {
            Some((name, value)) => (name, Some(value)),
            None => (option, next),
        };
        return (name == "--unset" && unsets_path(value)).then(|| lookup_swap(option));
    }
    let chars: Vec<char> = option.chars().collect();
    for at in 1..chars.len() {
        let letter = chars[at];
        if letter == 'P' {
            return Some(lookup_swap("-P"));
        }
        if letter == 'u' {
            let attached: String = chars[at + 1..].iter().collect();
            let value = if at + 1 < chars.len() {
                Some(attached.as_str())
            } else {
                next
            };
            return unsets_path(value).then(|| lookup_swap("-u PATH"));
        }
        if "CLUS".contains(letter) {
            return None;
        }
    }
    None
}

fn wrapper_assignment_risk(ast: Ast<'_>, command: Node<'_>) -> Option<String> {
    let mut words: Vec<String> = Vec::new();
    if let Some(name) = command.child_by_field_name("name") {
        words.push(ast.text(name).replace(['"', '\''], ""));
    }
    for argument in ast.fields(command, "argument") {
        words.push(ast.text(argument).replace(['"', '\''], ""));
    }
    let mut assignments: Vec<String> = Vec::new();
    let mut wrapper: Option<String> = None;
    let mut at = 0;
    let mut operands = 0usize;
    while at < words.len() {
        let word = &words[at];
        if is_wrapper(word) {
            let name = base(word).to_owned();
            operands = leading_operands(&name);
            wrapper = Some(name);
            at += 1;
        } else if wrapper.is_none() {
            break;
        } else if is(&ESCAPED_NAME, word) {
            return Some(format!(
                "`{word}` spells a variable name with an escape or expansion the line does not resolve; write the name plainly"
            ));
        } else if is(&ASSIGNMENT, word) {
            assignments.push(word.clone());
            at += 1;
        } else if word.starts_with('-') {
            if wrapper.as_deref() == Some("env")
                && let Some(because) = env_lookup_swap(word, words.get(at + 1).map(String::as_str))
            {
                return Some(because);
            }
            at += option_width(wrapper.as_deref().unwrap_or(""), word).unwrap_or(1);
        } else if operands > 0 {
            operands -= 1;
            at += 1;
        } else {
            break;
        }
    }
    let program = words.get(at).map(|w| base(w).to_owned());
    for word in assignments {
        let numeric = is(&DIGITS, &word);
        if let Some(because) = setting_risk(&word, numeric, program.as_deref()) {
            return Some(because);
        }
    }
    None
}

fn environment_change(ast: Ast<'_>, root: Node<'_>, prefixes: bool) -> Option<String> {
    for node in ast.descendants(root, &["variable_assignment"]) {
        if !prefixes && node.parent().is_some_and(|p| p.kind() == "command") {
            continue;
        }
        let numeric = numeric_value(ast, node.child_by_field_name("value"));
        if let Some(because) = setting_risk(ast.text(node), numeric, None) {
            return Some(because);
        }
    }
    if prefixes {
        for node in ast.descendants(root, &["command"]) {
            if let Some(because) = wrapper_assignment_risk(ast, node) {
                return Some(because);
            }
        }
    }
    for node in ast.descendants(root, &["declaration_command", "unset_command"]) {
        let because = if node.kind() == "declaration_command" {
            declaration_risk(ast, node, prefixes)
        } else {
            unset_risk(ast, node)
        };
        if because.is_some() {
            return because;
        }
    }
    None
}

/// Why `root` may run a program or code no command of it names: a variable set as `environment_change` judges it, or a
/// `-v` test of a subscript bash evaluates.
pub(crate) fn program_swap(ast: Ast<'_>, root: Node<'_>, prefixes: bool) -> Option<String> {
    let test = hidden_variable_test(ast, root);
    environment_change(ast, root, prefixes).or_else(|| {
        test.map(|test| {
            format!(
                "the test `{test}` names a variable or subscript the line does not spell out, and bash evaluates a subscript there, command substitution included; test a plain name (`-v name`, `-v a[0]`)"
            )
        })
    })
}
