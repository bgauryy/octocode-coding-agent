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
    let mut text: String = ancestors.iter().map(|more| pipe(*more)).collect();
    text.push_str(branch(last));
    text
}
