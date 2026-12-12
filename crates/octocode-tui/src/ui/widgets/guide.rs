//! Tree guides: the pipes, tees and elbows that draw a branch, shared by every tree surface.

use crate::theme::glyphs;

/// The column under an ancestor: a pipe while more siblings follow, else blank of the same width.
pub fn pipe(more: bool) -> &'static str {
    if more { glyphs::set().tree_pipe } else { "   " }
}

/// The connector before a node: an elbow for the last sibling, else a tee.
pub fn branch(last: bool) -> &'static str {
    let set = glyphs::set();
    if last { set.tree_elbow } else { set.tree_tee }
}

/// The guides before a node: one column per ancestor (`more` = it has later siblings), then its connector.
pub fn prefix(ancestors: &[bool], last: bool) -> String {
    let mut text = build(ancestors.iter().map(|more| Level::Pipe(*more)));
    text.push_str(branch(last));
    text
}

/// One column of a tree row's guides.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Level<'a> {
    /// Under an ancestor: a pipe while more siblings follow (`true`), else blank.
    Pipe(bool),
    /// Nothing drawn, the width of a column.
    Blank,
    /// The node's own connector: its stem, then `mark` (the rule, or a fold mark) and a space.
    Connector { last: bool, mark: &'a str },
}

/// The guides of one row, built from its columns left to right; every tree surface draws through this.
pub fn build<'a>(levels: impl IntoIterator<Item = Level<'a>>) -> String {
    let set = glyphs::set();
    let mut text = String::new();
    for level in levels {
        match level {
            Level::Pipe(more) => text.push_str(pipe(more)),
            Level::Blank => text.push_str("   "),
            Level::Connector { last, mark } => {
                text.push_str(set.tree_stem(last));
                text.push_str(mark);
                text.push(' ');
            }
        }
    }
    text
}

/// The guides before the wrapped rows of a node: its ancestors' columns, then a pipe while siblings follow.
pub fn continuation(ancestors: &[bool], last: bool) -> String {
    build(
        ancestors
            .iter()
            .map(|more| Level::Pipe(*more))
            .chain([Level::Pipe(!last)]),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_connector_with_the_rule_is_the_branch_in_both_glyph_sets() {
        for ascii in [false, true] {
            let check = || {
                let rule = glyphs::set().rule;
                for last in [false, true] {
                    assert_eq!(build([Level::Connector { last, mark: rule }]), branch(last));
                }
            };
            if ascii {
                glyphs::with_ascii(check);
            } else {
                check();
            }
        }
    }

    #[test]
    fn prefix_and_continuation_share_the_ancestor_columns() {
        let ancestors = [true, false];
        let prefix = prefix(&ancestors, true);
        let rest = continuation(&ancestors, true);
        assert_eq!(
            prefix.chars().count(),
            rest.chars().count(),
            "{prefix:?} {rest:?}"
        );
        assert_eq!(prefix.chars().next(), rest.chars().next());
    }
}
