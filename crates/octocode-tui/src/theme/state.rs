//! The state design tokens: one table from a `UiState` to its marks, colour role and motion. Every surface that draws
//! a state (tool, bash, subagent, footer light, agents bucket, turn end, sessions modal) reads `spec`; none names a
//! colour token for a state itself. Marks that are not states (selection, delete, alerts) live in `GlyphSet`.

use super::Token;
use crate::protocol::UiState;

/// How a state's mark moves.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Motion {
    /// Still.
    None,
    /// The phase circle steps on the shared motion step while the state lasts.
    Step,
    /// A bright-to-role-colour settle for 450 ms, once, when the state is entered.
    Settle,
    /// A flare toward the bright end for 450 ms, once, when the state is entered.
    Flare,
}

/// One row of the table.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StateSpec {
    /// The light of rows and footers (Unicode).
    pub light: &'static str,
    /// The light in an ASCII locale.
    pub light_ascii: &'static str,
    /// The assertion mark of a finished result (Unicode).
    pub outcome: &'static str,
    /// The outcome mark in an ASCII locale.
    pub outcome_ascii: &'static str,
    /// The one colour role of the state on every surface.
    pub token: Token,
    pub motion: Motion,
}

const fn row(
    light: &'static str,
    light_ascii: &'static str,
    outcome: &'static str,
    outcome_ascii: &'static str,
    token: Token,
    motion: Motion,
) -> StateSpec {
    StateSpec {
        light,
        light_ascii,
        outcome,
        outcome_ascii,
        token,
        motion,
    }
}

/// Rows in `index` order: pending (and unknown), running, waiting, done, failed, stopped.
const TABLE: [StateSpec; 6] = [
    row("○", "o", "○", "o", Token::Dim, Motion::None),
    row("◐", "*", "◐", "*", Token::Accent, Motion::Step),
    row("◇", "?", "◇", "?", Token::Warning, Motion::None),
    row("●", "+", "✓", "+", Token::Success, Motion::Settle),
    row("✗", "x", "✗", "x", Token::Error, Motion::Flare),
    row("⊘", "#", "⊘", "#", Token::Muted, Motion::None),
];

const fn index(state: &UiState) -> usize {
    match state {
        UiState::Pending | UiState::Other(_) => 0,
        UiState::Running => 1,
        UiState::Waiting => 2,
        UiState::Done => 3,
        UiState::Failed => 4,
        UiState::Stopped => 5,
    }
}

/// The table row of a state.
pub const fn spec(state: &UiState) -> &'static StateSpec {
    &TABLE[index(state)]
}

/// The lights of every state in table order, Unicode or ASCII (`GlyphSet::lights`).
pub const fn lights(ascii: bool) -> [&'static str; 6] {
    let mut out = [""; 6];
    let mut at = 0;
    while at < 6 {
        out[at] = if ascii {
            TABLE[at].light_ascii
        } else {
            TABLE[at].light
        };
        at += 1;
    }
    out
}

/// The outcome marks of every state in table order (`GlyphSet::outcomes`).
pub const fn outcomes(ascii: bool) -> [&'static str; 6] {
    let mut out = [""; 6];
    let mut at = 0;
    while at < 6 {
        out[at] = if ascii {
            TABLE[at].outcome_ascii
        } else {
            TABLE[at].outcome
        };
        at += 1;
    }
    out
}

/// The position of a state in `GlyphSet::lights` and `outcomes`.
pub const fn slot(state: &UiState) -> usize {
    index(state)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_table_keeps_the_documented_marks() {
        assert_eq!(lights(false), ["○", "◐", "◇", "●", "✗", "⊘"]);
        assert_eq!(outcomes(false), ["○", "◐", "◇", "✓", "✗", "⊘"]);
        assert_eq!(lights(true), ["o", "*", "?", "+", "x", "#"]);
        assert_eq!(spec(&UiState::Other("x".into())), spec(&UiState::Pending));
        assert_eq!(spec(&UiState::Stopped).token, Token::Muted);
        assert_eq!(spec(&UiState::Done).motion, Motion::Settle);
    }
}
