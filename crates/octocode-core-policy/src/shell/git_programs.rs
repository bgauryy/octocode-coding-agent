//! Programs a git command line names: git runs the value of some settings as a shell command or loads programs and
//! configuration from where they point. Ports `shell/git-programs.ts` (`programSetting`, `gitVariable`).

use super::arithmetic::unquoted;
use super::tables::TABLES;

/// Why the assignment `text` (`NAME=value`) makes git run a program the line names, or `None`.
pub(crate) fn program_setting(text: &str) -> Option<String> {
    let name_end = text
        .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .unwrap_or(text.len());
    let name = &text[..name_end];
    let first = name.chars().next()?;
    if !(first.is_ascii_alphabetic() || first == '_') {
        return None;
    }
    let rest = text[name_end..]
        .strip_prefix('+')
        .unwrap_or(&text[name_end..]);
    let quoted = rest.strip_prefix('=')?;
    let value = unquoted(quoted);
    let because = format!(
        "`{name}=…` makes git run a program, load configuration or use other state the guard cannot judge"
    );
    if TABLES.git_program_variables.contains(name) {
        return if value
            .as_deref()
            .is_some_and(|v| TABLES.git_harmless_programs.contains(v))
        {
            None
        } else {
            Some(because)
        };
    }
    if TABLES.git_location_variables.contains(name) {
        return Some(because);
    }
    if TABLES.git_config_files.contains(name) {
        return if value.as_deref() == Some("/dev/null") {
            None
        } else {
            Some(because)
        };
    }
    (name.starts_with("GIT_CONFIG") && name != "GIT_CONFIG_NOSYSTEM").then_some(because)
}

/// Whether `program_setting` owns the variable `name`.
pub(crate) fn git_variable(name: &str) -> bool {
    name.starts_with("GIT_")
        || TABLES.git_program_variables.contains(name)
        || TABLES.git_location_variables.contains(name)
        || TABLES.git_config_files.contains(name)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_pager_that_prints_is_harmless_and_one_that_runs_code_is_not() {
        assert!(program_setting("GIT_PAGER=cat").is_none());
        assert!(program_setting("GIT_PAGER='sh -c x'").is_some());
        assert!(program_setting("GIT_DIR=/x").is_some());
        assert!(program_setting("FOO=1").is_none());
        assert!(program_setting("GIT_CONFIG_GLOBAL=/dev/null").is_none());
    }
}
