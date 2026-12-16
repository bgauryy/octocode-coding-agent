//! The contrast gate: every text token is readable on the background it is drawn on, in every built-in theme and
//! colour mode with a fixed palette. Text needs a WCAG ratio of 4.5; faint text and decoration need 3.0
//! (`Token::contrast_floor`). A colour the theme leaves at the terminal default is the user's own and is not measured.
//! A 16-colour terminal chooses what its 16 colours look like, so `octocode-ansi` and `Ansi16` are held to hue
//! families instead (`theme::ansi16`).

use super::color_mode::color_rgb;
use super::oklab::wcag_contrast;
use super::{ColorMode, Slot, Theme, Token, builtin_theme_names, contrast_reference};

/// Pairs allowed to stay under their floor, each with the ratio it is known to have and why it is allowed. An entry
/// only shrinks the gate: the test fails when a pair listed here meets its floor (remove the entry) or drops under
/// its listed ratio.
const ALLOWED: &[(&str, Token, f64, &str)] = &[
    (
        "dark",
        Token::ScrollbarTrack,
        1.9,
        "the track is the quiet lane the thumb slides in; the thumb carries the signal and is held to 3.0",
    ),
    (
        "light",
        Token::ScrollbarTrack,
        1.4,
        "the track is the quiet lane the thumb slides in; the thumb carries the signal and is held to 3.0",
    ),
];

struct Measure {
    theme: String,
    mode: ColorMode,
    token: Token,
    on: &'static str,
    ratio: f64,
    floor: f64,
}

/// Every measured pair of one theme in one mode.
fn measure(name: &str, mode: ColorMode) -> Vec<Measure> {
    let theme = Theme::builtin(name, mode).expect("a built-in theme");
    let terminal = contrast_reference(theme.appearance);
    let mut out = Vec::new();
    let mut take = |token: Token, on: &'static str, background| {
        if let Some(fg) = color_rgb(theme.color(token)) {
            out.push(Measure {
                theme: name.to_string(),
                mode,
                token,
                on,
                ratio: wcag_contrast(fg, background),
                floor: token.contrast_floor(),
            });
        }
    };
    for &token in Token::ALL {
        if token.slot() != Slot::Foreground {
            continue;
        }
        if !token.is_band_text() {
            take(token, "terminal", terminal);
        }
        for &band in token.bands() {
            if theme.paints_background(band)
                && let Some(bg) = color_rgb(theme.color(band))
            {
                take(token, band.name(), bg);
            }
        }
    }
    out
}

fn allowed(measure: &Measure) -> Option<&'static (&'static str, Token, f64, &'static str)> {
    ALLOWED.iter().find(|(theme, token, ..)| {
        *theme == measure.theme && *token == measure.token && measure.on == "terminal"
    })
}

fn gated_themes() -> impl Iterator<Item = String> {
    builtin_theme_names()
        .into_iter()
        .filter(|name| *name != "octocode-ansi")
        .map(str::to_string)
}

#[test]
fn every_text_token_meets_its_contrast_floor_in_every_theme_and_mode() {
    let mut short = Vec::new();
    for name in gated_themes() {
        for mode in [ColorMode::TrueColor, ColorMode::Ansi256] {
            for m in measure(&name, mode) {
                if m.ratio < m.floor && allowed(&m).is_none_or(|(_, _, known, _)| m.ratio < *known)
                {
                    short.push(format!(
                        "{}/{:?}: {} on {} = {:.2} < {}",
                        m.theme,
                        m.mode,
                        m.token.name(),
                        m.on,
                        m.ratio,
                        m.floor
                    ));
                }
            }
        }
    }
    short.sort();
    assert!(
        short.is_empty(),
        "{} below floor:\n{}",
        short.len(),
        short.join("\n")
    );
}

#[test]
fn an_allowed_pair_still_needs_its_allowance() {
    for (theme, token, known, why) in ALLOWED {
        assert!(!why.is_empty());
        for mode in [ColorMode::TrueColor, ColorMode::Ansi256] {
            let m = measure(theme, mode)
                .into_iter()
                .find(|m| m.token == *token && m.on == "terminal")
                .unwrap_or_else(|| panic!("{theme}/{mode:?}: {} is not measured", token.name()));
            assert!(
                m.ratio < m.floor,
                "{theme}/{mode:?}: {} now meets {}: drop its allowance",
                token.name(),
                m.floor
            );
            assert!(
                m.ratio >= *known,
                "{theme}/{mode:?}: {} fell to {:.2} below the allowed {known}",
                token.name(),
                m.ratio
            );
        }
    }
}
