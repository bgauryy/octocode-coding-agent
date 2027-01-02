//! What each permission mode does about an action class. Ports the data of `permission/action-classes.ts` (`MATRIX`,
//! which the corpus writer exports to `fixtures/shell-tables.json`).

use super::tables::TABLES;

/// The modes, in the order of a class's three rules.
const MODES: [&str; 3] = ["manual", "workspace", "full"];

/// What a mode does about a class.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Rule {
    Allow,
    Ask,
}

/// The rule of `mode` for `class`: `bypass` allows everything; an unknown class or mode asks (stricter, never looser).
pub(crate) fn mode_rule(mode: &str, class: &str) -> Rule {
    if mode == "bypass" {
        return Rule::Allow;
    }
    let mode = if mode.is_empty() { "full" } else { mode };
    let Some(at) = MODES.iter().position(|name| *name == mode) else {
        return Rule::Ask;
    };
    match TABLES.mode_rules.get(class).and_then(|rules| rules.get(at)) {
        Some(rule) if rule == "allow" => Rule::Allow,
        _ => Rule::Ask,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn modes_follow_the_matrix_and_bypass_allows_everything() {
        assert_eq!(mode_rule("manual", "shell"), Rule::Ask);
        assert_eq!(mode_rule("workspace", "shell"), Rule::Allow);
        assert_eq!(mode_rule("full", "shell"), Rule::Allow);
        assert_eq!(mode_rule("workspace", "shell.destructive"), Rule::Ask);
        assert_eq!(mode_rule("full", "shell.destructive"), Rule::Allow);
        assert_eq!(mode_rule("full", "shell.catastrophic"), Rule::Ask);
        assert_eq!(mode_rule("bypass", "shell.catastrophic"), Rule::Allow);
        assert_eq!(mode_rule("full", "no.such.class"), Rule::Ask);
        assert_eq!(mode_rule("", "shell"), Rule::Allow);
    }
}
