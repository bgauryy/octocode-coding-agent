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

    /// Guard test (a): every surface helper resolves the exact same glyph and `Token` for every `UiState`.
    #[test]
    fn every_surface_resolves_identical_glyph_and_token_for_every_ui_state() {
        use crate::theme::effects::{LightOptions, light_glyph, light_style, state_token};
        use crate::theme::glyphs::{self, with_ascii};
        use crate::theme::{ColorMode, Theme};

        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let states = [
            UiState::Pending,
            UiState::Running,
            UiState::Waiting,
            UiState::Done,
            UiState::Failed,
            UiState::Stopped,
            UiState::Other("unknown".to_string()),
        ];
        let settled_opts = LightOptions {
            now_ms: 10_000.0,
            since_ms: None,
            reduced_motion: true,
        };
        for state in &states {
            let row = spec(state);
            // Token consistency across state::spec, effects::state_token, design::state_token, and light_style.
            assert_eq!(state_token(state), row.token, "{state:?}");
            assert_eq!(
                crate::ui::design::state_token(state),
                row.token,
                "{state:?}"
            );
            assert_eq!(
                light_style(&theme, state, settled_opts),
                theme.style(row.token),
                "light_style mismatch for {state:?}"
            );
            // Glyph consistency across state::spec, GlyphSet (Unicode + ASCII), effects::light_glyph, and design::item_mark.
            let unicode = glyphs::set();
            assert_eq!(unicode.light(state), row.light, "{state:?}");
            assert_eq!(unicode.state(state), row.outcome, "{state:?}");
            with_ascii(|| {
                let ascii = glyphs::set();
                assert_eq!(ascii.light(state), row.light_ascii, "{state:?}");
                assert_eq!(ascii.state(state), row.outcome_ascii, "{state:?}");
                assert_eq!(
                    light_glyph(state, settled_opts),
                    row.light_ascii,
                    "reduced-motion ascii light_glyph mismatch for {state:?}"
                );
            });
            assert_eq!(
                light_glyph(state, settled_opts),
                row.light,
                "reduced-motion light_glyph mismatch for {state:?}"
            );
            let mark = crate::ui::design::item_mark(&theme, state);
            assert_eq!(mark.content.trim_end(), unicode.state(state), "{state:?}");
            assert_eq!(
                mark.style,
                theme.style(row.token),
                "item_mark style mismatch for {state:?}"
            );
        }
    }

    fn sources(dir: &std::path::Path, out: &mut Vec<std::path::PathBuf>) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                sources(&path, out);
            } else if path.extension().is_some_and(|ext| ext == "rs") {
                out.push(path);
            }
        }
    }

    /// The calls that draw a state glyph directly.
    const GLYPH_CALLS: [&str; 5] = [
        "state_glyph(",
        "set.state(",
        "glyphs::light(",
        "set.light(",
        ".light(&",
    ];

    /// Whether `line` calls `name(` as a whole identifier (`mark(` but not `item_mark(`), outside its definition.
    fn calls(line: &str, name: &str) -> bool {
        let call = format!("{name}(");
        line.match_indices(&call).any(|(at, _)| {
            let before = line[..at].chars().next_back();
            !before.is_some_and(|c| c.is_alphanumeric() || c == '_')
                && !line[..at].trim_end().ends_with("fn")
        })
    }

    /// Local helpers whose body draws a state glyph (`fn mark(set) -> &str { set.state(..) }`): a call to one is a
    /// state glyph too, so a helper cannot hide a literal colour beside it.
    fn glyph_helpers(lines: &[&str]) -> Vec<String> {
        let mut names = Vec::new();
        for (at, line) in lines.iter().enumerate() {
            let Some(rest) = line.trim_start().split("fn ").nth(1) else {
                continue;
            };
            if !line.trim_start().starts_with("fn ")
                && !line.trim_start().starts_with("pub")
                && !line.trim_start().starts_with("const fn")
            {
                continue;
            }
            let name: String = rest
                .chars()
                .take_while(|c| c.is_alphanumeric() || *c == '_')
                .collect();
            if name.is_empty() {
                continue;
            }
            let body = &lines[at + 1..(at + 8).min(lines.len())];
            let end = body
                .iter()
                .position(|line| line.starts_with('}'))
                .unwrap_or(body.len());
            if body[..end]
                .iter()
                .any(|line| GLYPH_CALLS.iter().any(|needle| line.contains(needle)))
            {
                names.push(name);
            }
        }
        names
    }

    #[test]
    fn the_guard_sees_through_a_glyph_helper() {
        let source = [
            "fn mark(set: &GlyphSet) -> &'static str {",
            "    set.state(&UiState::Done)",
            "}",
            "fn item_mark() {}",
        ];
        assert_eq!(glyph_helpers(&source), ["mark"]);
        assert!(calls(
            "    let head = paint.span(Token::Success, mark(set));",
            "mark"
        ));
        assert!(!calls("    let head = item_mark(set);", "mark"));
        assert!(!calls("fn mark(set: &GlyphSet) -> &'static str {", "mark"));
    }

    /// No surface names a colour role beside a state glyph, directly or through a local helper that draws one: it
    /// reads `state_token`.
    #[test]
    fn no_surface_pairs_a_state_glyph_with_a_literal_state_colour() {
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut files = Vec::new();
        sources(&root, &mut files);
        let mut hits = Vec::new();
        for path in files {
            let rel = path
                .strip_prefix(&root)
                .unwrap_or(&path)
                .to_string_lossy()
                .to_string();
            if rel.starts_with("theme") || rel.contains("tests") {
                continue;
            }
            let Ok(text) = std::fs::read_to_string(&path) else {
                continue;
            };
            let live = text.split("#[cfg(test)]").next().unwrap_or("");
            let lines: Vec<&str> = live.lines().collect();
            let helpers = glyph_helpers(&lines);
            for (at, line) in lines.iter().enumerate() {
                let glyph = GLYPH_CALLS.iter().any(|needle| line.contains(needle))
                    || helpers.iter().any(|name| calls(line, name));
                if !glyph {
                    continue;
                }
                let near = lines[at.saturating_sub(2)..(at + 3).min(lines.len())]
                    .iter()
                    // A non-state mark (`set.warning`) may carry its own role beside a state glyph.
                    .filter(|line| !line.contains("set.warning") && !line.contains("set().warning"))
                    .copied()
                    .collect::<Vec<_>>()
                    .join("\n");
                if ["Token::Error", "Token::Success", "Token::Warning"]
                    .iter()
                    .any(|token| near.contains(token))
                {
                    hits.push(format!("{rel}:{}", at + 1));
                }
            }
        }
        assert!(
            hits.is_empty(),
            "state colours named beside state glyphs: {hits:?}"
        );
    }
}
