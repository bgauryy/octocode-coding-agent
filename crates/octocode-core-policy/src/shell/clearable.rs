//! Whether clearing may replace a bash result with a placeholder that says "run the call again" (`clearableBash`):
//! running the line again only prints. It accepts what `read_only_command` accepts, and also a line whose `sed` only
//! prints and whose `awk` reads its whole program and finds no redirect, pipe, `system` or `getline`. Clearing keeps its
//! own rule because `read_only_command` gates plan mode and the reservation gate, where a wider reading would let a
//! command run unchecked; here a wrong "yes" costs one re-run of a printing command whose output was saved.

use super::awk::awk_effect;
use super::forms::awk_words;
use super::readers::read_only_command;
use super::sed::{sed_in_place, sed_writes};
use super::syntax::{Command, Kind, parse_syntax};
use super::words::wrapped_command;

pub(crate) fn clearable_bash(command: &str, powershell: bool) -> bool {
    if read_only_command(command, powershell) {
        return true;
    }
    if powershell {
        return false;
    }
    let syntax = parse_syntax(command);
    if syntax.incomplete || syntax.commands.is_empty() {
        return false;
    }
    if syntax
        .targets
        .iter()
        .any(|target| target.kind == Kind::Write)
    {
        return false;
    }
    syntax.commands.iter().all(prints_only)
}

/// One simple command of a parsed line: a printing `sed` or `awk` run directly, or any command `read_only_command` accepts.
fn prints_only(part: &Command) -> bool {
    let literals: Vec<Option<String>> = part.tokens.iter().map(|t| t.literal.clone()).collect();
    // A wrapper (`xargs`, `env`) or an assignment in front may add words or change what runs.
    if part.assignments.is_empty() && wrapped_command(&literals, 0) == Some(0) {
        let rest = literals.get(1..).unwrap_or(&[]);
        match literals.first().cloned().flatten() {
            Some(name) if name == "sed" => {
                let script = sed_writes(rest);
                return !sed_in_place(rest) && script.unread.is_none() && script.writes.is_empty();
            }
            Some(name) if awk_words(&name, rest).is_some() => {
                return awk_effect(&name, rest).is_none();
            }
            _ => {}
        }
    }
    read_only_command(&part.raw, false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn printing_sed_and_awk_clear_but_writers_do_not() {
        assert!(clearable_bash("ls -la", false));
        assert!(clearable_bash("cd src && sed 's/a/b/' x.ts", false));
        assert!(clearable_bash("awk '{print $1}' f | head", false));
        assert!(!clearable_bash("sed -i 's/a/b/' x.ts", false));
        assert!(!clearable_bash("awk '{print > \"o\"}' f", false));
        assert!(!clearable_bash("sed 's/a/b/' x > y", false));
        assert!(!clearable_bash("env sed 's/a/b/w o' x", false));
        assert!(!clearable_bash("sed 's/a/b/' x", true));
    }
}
