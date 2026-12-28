//! The 16-colour terminal pins its key semantic colours by hand. Nearest-colour reduction can move a hue to a
//! neighbouring family (a green that lands on cyan, a red on magenta), and in 16 colours the meaning of success,
//! error and warning is carried by hue alone. Every other token still reduces to its nearest ANSI colour.

use super::Appearance;
use super::oklab::{ANSI16_RGB, Rgb, rgb_to_oklch};
use super::tokens::Token;

/// How far (degrees of OKLCH hue) a theme's own colour may sit from its pin and still be drawn as the pin. A theme
/// that gives a token another hue on purpose (the colour-blind themes make success blue) keeps that hue.
const PIN_REACH: f64 = 50.0;

fn hue_gap(a: f64, b: f64) -> f64 {
    let gap = (a - b).abs() % 360.0;
    gap.min(360.0 - gap)
}

/// The pinned ANSI index for `token` drawn from `rgb`, when the theme's colour is the family the pin stands for.
pub fn reduce(token: Token, rgb: Rgb, appearance: Appearance) -> Option<u8> {
    let index = pinned(token, appearance)?;
    let theme_hue = rgb_to_oklch(rgb).h;
    let pin_hue = rgb_to_oklch(ANSI16_RGB[usize::from(index)]).h;
    (hue_gap(theme_hue, pin_hue) <= PIN_REACH).then_some(index)
}

/// The ANSI index (0-15) `token` is drawn in on a 16-colour terminal, when it is pinned. Dark terminals take the
/// bright variants, which hold their contrast on a dark background; light terminals take the normal ones.
pub const fn pinned(token: Token, appearance: Appearance) -> Option<u8> {
    let (dark, light) = match token {
        Token::Success | Token::ToolDiffAdded => (10, 2),
        Token::Error | Token::ToolDiffRemoved => (9, 1),
        Token::Warning => (11, 3),
        Token::Accent | Token::BorderAccent => (13, 5),
        Token::Running => (14, 6),
        Token::MdLink => (12, 4),
        _ => return None,
    };
    Some(match appearance {
        Appearance::Dark => dark,
        Appearance::Light => light,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::theme::color_mode::color_rgb;
    use crate::theme::oklab::{ANSI16_RGB, rgb_to_oklch};
    use crate::theme::{ColorMode, Theme, builtin_theme_names};

    /// Hue ranges in OKLCH degrees: the family a colour has to stay in.
    fn in_family(index: u8, from: f64, to: f64) -> bool {
        let hue = rgb_to_oklch(ANSI16_RGB[usize::from(index)]).h;
        if from <= to {
            (from..=to).contains(&hue)
        } else {
            hue >= from || hue <= to
        }
    }

    const GREEN: (f64, f64) = (120.0, 160.0);
    const RED: (f64, f64) = (15.0, 40.0);
    const YELLOW: (f64, f64) = (85.0, 120.0);
    const MAGENTA: (f64, f64) = (300.0, 340.0);
    const BLUE: (f64, f64) = (250.0, 290.0);

    #[test]
    fn each_pin_stays_in_its_hue_family() {
        for appearance in [Appearance::Dark, Appearance::Light] {
            let family = |token, (from, to): (f64, f64)| {
                let index = pinned(token, appearance).expect("pinned");
                assert!(
                    in_family(index, from, to),
                    "{token:?} {appearance:?} index {index} left its family"
                );
            };
            family(Token::Success, GREEN);
            family(Token::ToolDiffAdded, GREEN);
            family(Token::Error, RED);
            family(Token::ToolDiffRemoved, RED);
            family(Token::Warning, YELLOW);
            family(Token::Accent, MAGENTA);
            family(Token::MdLink, BLUE);
        }
    }

    #[test]
    fn a_16_colour_theme_draws_green_green_and_red_red_and_keeps_accent_apart_from_error() {
        for name in builtin_theme_names() {
            if name == "octocode-ansi" {
                continue;
            }
            let theme = Theme::builtin(name, ColorMode::Ansi16).unwrap();
            // The colour-blind themes make success blue on purpose: only its apartness from error is pinned.
            if name.contains("colorblind") {
                assert_ne!(
                    theme.color(Token::Success),
                    theme.color(Token::Error),
                    "{name}: success and error share a colour"
                );
                continue;
            }
            let rgb = |token| color_rgb(theme.color(token)).expect("a palette colour");
            let hue = |token| rgb_to_oklch(rgb(token)).h;
            let near = |token, (from, to): (f64, f64)| {
                let h = hue(token);
                assert!(
                    (from..=to).contains(&h) || (from > to && (h >= from || h <= to)),
                    "{name}: {token:?} hue {h:.0} is outside {from}..{to}"
                );
            };
            near(Token::Success, GREEN);
            near(Token::Error, RED);
            near(Token::Warning, YELLOW);
            near(Token::ToolDiffAdded, GREEN);
            near(Token::ToolDiffRemoved, RED);
            assert_ne!(
                theme.color(Token::Accent),
                theme.color(Token::Error),
                "{name}: accent and error share a colour"
            );
        }
    }
}
