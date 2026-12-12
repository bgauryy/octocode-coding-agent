//! Marks the host writes into its own text. They are protocol text, not the client's glyph choice: the client
//! reads them to pick a style and never draws them from here, so they hold in every locale and do not follow
//! `GlyphSet`.

/// A host line that opens a thought of an agent (`✻ `).
pub const THOUGHT: &str = "✻ ";
/// A host line that opens a hint (`→ `).
pub const HINT: &str = "→ ";
/// Marks a host failure line starts with.
pub const FAILURE: [char; 3] = ['✗', '✖', '×'];
/// Marks a host warning line starts with.
pub const WARNING: [&str; 2] = ["⚠", "▲"];
/// Every status mark a host notice may bring, stripped so the label is the one mark.
pub const NOTICE_MARKS: [char; 4] = ['⚠', '▲', '✗', '✓'];

/// Whether `text` is a host thought line.
pub fn is_thought(text: &str) -> bool {
    text.starts_with(THOUGHT)
}
