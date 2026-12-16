//! Terminal colour capability and colour degradation (truecolor -> 256 -> 16 -> none).
//!
//! Detection reads the process environment: `NO_COLOR`, `FORCE_COLOR`, the truecolor hints and the terminals known to
//! draw 24-bit colour. RGB goes to the nearest 256-palette index or ANSI16 colour, palette indices stay, `NO_COLOR`
//! strips every colour while text attributes keep applying. The host owns settings overrides: this side only reads the
//! process environment and an optional truecolor override from the host.

use ratatui::style::Color;

use super::oklab::{Rgb, indexed_to_rgb, rgb_to_ansi16, rgb_to_ansi256};

/// How many colours the terminal shows.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ColorMode {
    #[default]
    TrueColor,
    Ansi256,
    Ansi16,
    /// `NO_COLOR`: no colour escapes at all.
    NoColor,
}

/// `FORCE_COLOR` asks for colour: set, and not empty, `0` or `false`.
pub fn is_color_forced(env: &impl Fn(&str) -> Option<String>) -> bool {
    env("FORCE_COLOR").is_some_and(|value| {
        let value = value.trim().to_ascii_lowercase();
        !value.is_empty() && value != "0" && value != "false"
    })
}

/// The environment asks for no colour: a non-empty `NO_COLOR` or `OCTOCODE_NO_COLOR`, or `TERM=dumb`, unless
/// `FORCE_COLOR` forces colour on.
pub fn is_color_disabled(env: &impl Fn(&str) -> Option<String>) -> bool {
    if is_color_forced(env) {
        return false;
    }
    let set = |name: &str| env(name).is_some_and(|value| !value.is_empty());
    set("NO_COLOR")
        || set("OCTOCODE_NO_COLOR")
        || env("TERM").is_some_and(|term| term.to_lowercase() == "dumb")
}

/// Terminals that name themselves as 16-colour: the Linux console, `ansi`, VT100/VT220, `xterm-color`, `*-16color`.
pub fn is_16_color_term(term: Option<&str>) -> bool {
    let name = term.unwrap_or("").to_lowercase();
    matches!(
        name.as_str(),
        "linux" | "ansi" | "cygwin" | "vt100" | "vt220" | "xterm-color"
    ) || name.ends_with("-16color")
}

/// One environment test: how a variable identifies a terminal. Values compare lower-cased.
#[derive(Clone, Copy)]
enum Probe {
    /// The variable is set and not empty.
    Set(&'static str),
    /// The variable equals the value.
    Is(&'static str, &'static str),
    /// The variable starts with the value.
    StartsWith(&'static str, &'static str),
    /// The variable contains the value.
    Contains(&'static str, &'static str),
}

impl Probe {
    fn matches(self, env: &impl Fn(&str) -> Option<String>) -> bool {
        let lower = |name: &str| env(name).unwrap_or_default().to_lowercase();
        match self {
            Self::Set(name) => env(name).is_some_and(|value| !value.is_empty()),
            Self::Is(name, value) => lower(name) == value,
            Self::StartsWith(name, value) => lower(name).starts_with(value),
            Self::Contains(name, value) => lower(name).contains(value),
        }
    }
}

/// Multiplexers pass on the colour hint only, whatever the outer terminal is.
const MULTIPLEXERS: &[Probe] = &[
    Probe::Set("TMUX"),
    Probe::Set("STY"),
    Probe::StartsWith("TERM", "tmux"),
    Probe::StartsWith("TERM", "screen"),
];

/// Terminals that pass on the hint only (a host that wraps another terminal).
const HINT_ONLY: &[Probe] = &[Probe::Is("TERM_PROGRAM", "herdr")];

/// Terminals known to draw 24-bit colour without saying so. Add a terminal here, not in code.
const TRUE_COLOR_TERMINALS: &[Probe] = &[
    // rex
    Probe::Is("TERM_PROGRAM", "rex"),
    // kitty
    Probe::Set("KITTY_WINDOW_ID"),
    Probe::Is("TERM_PROGRAM", "kitty"),
    Probe::Is("TERM", "xterm-kitty"),
    // Ghostty
    Probe::Is("TERM_PROGRAM", "ghostty"),
    Probe::Contains("TERM", "ghostty"),
    Probe::Set("GHOSTTY_RESOURCES_DIR"),
    // WezTerm
    Probe::Set("WEZTERM_PANE"),
    Probe::Is("TERM_PROGRAM", "wezterm"),
    // Warp
    Probe::Is("TERM_PROGRAM", "warpterminal"),
    Probe::Set("WARP_SESSION_ID"),
    Probe::Set("WARP_TERMINAL_SESSION_UUID"),
    // iTerm2
    Probe::Set("ITERM_SESSION_ID"),
    Probe::Is("TERM_PROGRAM", "iterm.app"),
    // Windows Terminal, Alacritty, VS Code, Zed, JetBrains
    Probe::Set("WT_SESSION"),
    Probe::Is("TERM_PROGRAM", "alacritty"),
    Probe::Is("TERM_PROGRAM", "vscode"),
    Probe::Is("TERM_PROGRAM", "zed"),
    Probe::Is("TERMINAL_EMULATOR", "jetbrains-jediterm"),
];

/// Whether the terminal draws 24-bit colour: `COLORTERM`/`TERM=*-direct` hints, and the terminals known to
/// (`TRUE_COLOR_TERMINALS`). Multiplexers pass on the hint only; Windows consoles are truecolor.
pub fn supports_true_color(env: &impl Fn(&str) -> Option<String>, windows: bool) -> bool {
    let lower = |name: &str| env(name).unwrap_or_default().to_lowercase();
    let color_term = lower("COLORTERM");
    let hint =
        color_term == "truecolor" || color_term == "24bit" || lower("TERM").ends_with("-direct");
    let any = |probes: &[Probe]| probes.iter().any(|probe| probe.matches(env));
    if any(MULTIPLEXERS) || any(HINT_ONLY) {
        return hint;
    }
    windows || any(TRUE_COLOR_TERMINALS) || hint
}

impl ColorMode {
    /// The host's `host.meta.terminal.colorMode`: `none`, `16color`, `256color` or
    /// `truecolor`; `None` for anything else, and the client detects the mode itself (`--demo`).
    pub fn from_host(name: &str) -> Option<Self> {
        match name {
            "none" => Some(Self::NoColor),
            "16color" => Some(Self::Ansi16),
            "256color" => Some(Self::Ansi256),
            "truecolor" => Some(Self::TrueColor),
            _ => None,
        }
    }

    /// Detects the mode from the process environment.
    pub fn detect() -> Self {
        Self::detect_from(|name| std::env::var(name).ok())
    }

    /// Detects the mode from an environment lookup (testable).
    pub fn detect_from(env: impl Fn(&str) -> Option<String>) -> Self {
        Self::detect_with(env, cfg!(windows), None)
    }

    /// Detects the mode with an explicit platform and a truecolor override (the host's capability setting wins over
    /// detection). `OCTOCODE_TRUE_COLOR=1|0` overrides detection too.
    pub fn detect_with(
        env: impl Fn(&str) -> Option<String>,
        windows: bool,
        true_color_override: Option<bool>,
    ) -> Self {
        if is_color_disabled(&env) {
            return Self::NoColor;
        }
        let env_override = match env("OCTOCODE_TRUE_COLOR").as_deref() {
            Some("1") => Some(true),
            Some("0") => Some(false),
            _ => None,
        };
        let true_color = true_color_override
            .or(env_override)
            .unwrap_or_else(|| supports_true_color(&env, windows));
        if true_color {
            Self::TrueColor
        } else if is_16_color_term(env("TERM").as_deref()) {
            Self::Ansi16
        } else {
            Self::Ansi256
        }
    }

    /// Whether the terminal can show a blend of two colours: truecolor or 256 colours .
    pub const fn can_blend(self) -> bool {
        matches!(self, Self::TrueColor | Self::Ansi256)
    }
}

/// The ratatui colour for ANSI index 0-15, which draws as SGR 30-37 / 90-97 (and 40-47 / 100-107).
fn ansi16_color(index: u8) -> Color {
    match index {
        0 => Color::Black,
        1 => Color::Red,
        2 => Color::Green,
        3 => Color::Yellow,
        4 => Color::Blue,
        5 => Color::Magenta,
        6 => Color::Cyan,
        7 => Color::Gray,
        8 => Color::DarkGray,
        9 => Color::LightRed,
        10 => Color::LightGreen,
        11 => Color::LightYellow,
        12 => Color::LightBlue,
        13 => Color::LightMagenta,
        14 => Color::LightCyan,
        _ => Color::White,
    }
}

/// The sRGB value of a ratatui colour, where it has one.
pub(crate) fn color_rgb(color: Color) -> Option<Rgb> {
    match color {
        Color::Rgb(r, g, b) => Some(Rgb(r, g, b)),
        Color::Indexed(index) => Some(indexed_to_rgb(index)),
        Color::Black => Some(indexed_to_rgb(0)),
        Color::Red => Some(indexed_to_rgb(1)),
        Color::Green => Some(indexed_to_rgb(2)),
        Color::Yellow => Some(indexed_to_rgb(3)),
        Color::Blue => Some(indexed_to_rgb(4)),
        Color::Magenta => Some(indexed_to_rgb(5)),
        Color::Cyan => Some(indexed_to_rgb(6)),
        Color::Gray => Some(indexed_to_rgb(7)),
        Color::DarkGray => Some(indexed_to_rgb(8)),
        Color::LightRed => Some(indexed_to_rgb(9)),
        Color::LightGreen => Some(indexed_to_rgb(10)),
        Color::LightYellow => Some(indexed_to_rgb(11)),
        Color::LightBlue => Some(indexed_to_rgb(12)),
        Color::LightMagenta => Some(indexed_to_rgb(13)),
        Color::LightCyan => Some(indexed_to_rgb(14)),
        Color::White => Some(indexed_to_rgb(15)),
        Color::Reset => None,
    }
}

/// `color` as the terminal in `mode` can show it. The terminal default (`Reset`) stays the default in every mode but
/// `NoColor`, where nothing is coloured at all.
pub fn degrade(color: Color, mode: ColorMode) -> Color {
    match mode {
        ColorMode::NoColor => Color::Reset,
        ColorMode::TrueColor => color,
        ColorMode::Ansi256 => match color {
            Color::Rgb(r, g, b) => Color::Indexed(rgb_to_ansi256(Rgb(r, g, b))),
            other => other,
        },
        ColorMode::Ansi16 => match color {
            Color::Reset => Color::Reset,
            Color::Indexed(index) if index < 16 => ansi16_color(index),
            other => match color_rgb(other) {
                Some(rgb) => ansi16_color(rgb_to_ansi16(rgb)),
                None => other,
            },
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env<'a>(pairs: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<String> + 'a {
        move |name| {
            pairs
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| (*value).to_string())
        }
    }

    fn detect(pairs: &[(&str, &str)]) -> ColorMode {
        ColorMode::detect_with(env(pairs), false, None)
    }

    #[test]
    fn every_listed_terminal_is_truecolor_alone_and_only_a_hint_behind_a_multiplexer() {
        let probe_env = |probe: Probe| -> Vec<(&'static str, &'static str)> {
            match probe {
                Probe::Set(name) => vec![(name, "1")],
                Probe::Is(name, value) | Probe::StartsWith(name, value) => vec![(name, value)],
                Probe::Contains(name, value) => vec![(name, value)],
            }
        };
        for probe in TRUE_COLOR_TERMINALS {
            let mut pairs = probe_env(*probe);
            pairs.push(("TERM", "xterm-256color"));
            assert!(supports_true_color(&env(&pairs), false));
            pairs.push(("TMUX", "/tmp/x"));
            assert!(!supports_true_color(&env(&pairs), false));
        }
    }

    #[test]
    fn honours_no_color_and_force_color() {
        assert_eq!(
            detect(&[("NO_COLOR", "1"), ("COLORTERM", "truecolor")]),
            ColorMode::NoColor
        );
        assert_eq!(
            detect(&[("OCTOCODE_NO_COLOR", "1"), ("COLORTERM", "truecolor")]),
            ColorMode::NoColor
        );
        assert_eq!(detect(&[("TERM", "DUMB")]), ColorMode::NoColor);
        assert_eq!(
            detect(&[("NO_COLOR", ""), ("COLORTERM", "24bit")]),
            ColorMode::TrueColor
        );
        assert_eq!(
            detect(&[
                ("NO_COLOR", "1"),
                ("FORCE_COLOR", "1"),
                ("TERM", "xterm-256color")
            ]),
            ColorMode::Ansi256
        );
        assert_eq!(
            detect(&[("NO_COLOR", "1"), ("FORCE_COLOR", "false")]),
            ColorMode::NoColor
        );
        assert_eq!(
            degrade(Color::Rgb(1, 2, 3), ColorMode::NoColor),
            Color::Reset
        );
    }

    #[test]
    fn detects_truecolor_256_and_16() {
        assert_eq!(detect(&[("COLORTERM", "truecolor")]), ColorMode::TrueColor);
        assert_eq!(detect(&[("TERM", "xterm-direct")]), ColorMode::TrueColor);
        assert_eq!(detect(&[("TERM", "xterm-256color")]), ColorMode::Ansi256);
        assert_eq!(detect(&[]), ColorMode::Ansi256);
        assert_eq!(detect(&[("TERM", "linux")]), ColorMode::Ansi16);
        assert_eq!(detect(&[("TERM", "xterm-color")]), ColorMode::Ansi16);
        assert_eq!(detect(&[("TERM", "rxvt-16color")]), ColorMode::Ansi16);
    }

    #[test]
    fn known_terminals_and_multiplexers() {
        assert_eq!(
            detect(&[("TERM_PROGRAM", "iTerm.app"), ("TERM", "xterm-256color")]),
            ColorMode::TrueColor
        );
        assert_eq!(detect(&[("KITTY_WINDOW_ID", "3")]), ColorMode::TrueColor);
        // tmux passes on the hint only, whatever the outer terminal is.
        assert_eq!(
            detect(&[
                ("TMUX", "/tmp/x"),
                ("TERM_PROGRAM", "iTerm.app"),
                ("TERM", "screen-256color")
            ]),
            ColorMode::Ansi256
        );
        assert_eq!(
            detect(&[("TMUX", "/tmp/x"), ("COLORTERM", "truecolor")]),
            ColorMode::TrueColor
        );
        assert_eq!(
            ColorMode::detect_with(env(&[]), true, None),
            ColorMode::TrueColor
        );
    }

    #[test]
    fn overrides_win_over_detection() {
        assert_eq!(
            ColorMode::detect_with(env(&[("COLORTERM", "truecolor")]), false, Some(false)),
            ColorMode::Ansi256
        );
        assert_eq!(
            detect(&[("OCTOCODE_TRUE_COLOR", "1")]),
            ColorMode::TrueColor
        );
        assert_eq!(
            detect(&[("OCTOCODE_TRUE_COLOR", "0"), ("COLORTERM", "truecolor")]),
            ColorMode::Ansi256
        );
    }

    #[test]
    fn degrades_rgb_per_mode() {
        let purple = Color::Rgb(0xC0, 0x84, 0xFC);
        assert_eq!(degrade(purple, ColorMode::TrueColor), purple);
        assert_eq!(degrade(purple, ColorMode::Ansi256), Color::Indexed(141));
        assert_eq!(degrade(purple, ColorMode::Ansi16), Color::LightMagenta);
        assert_eq!(
            degrade(Color::Rgb(0xFF, 0, 0), ColorMode::Ansi16),
            Color::LightRed
        );
        assert_eq!(
            degrade(Color::Rgb(0x16, 0x1B, 0x22), ColorMode::Ansi16),
            Color::Black
        );
    }

    #[test]
    fn palette_indices_and_defaults_survive_degradation() {
        assert_eq!(
            degrade(Color::Indexed(13), ColorMode::Ansi256),
            Color::Indexed(13)
        );
        assert_eq!(
            degrade(Color::Indexed(13), ColorMode::Ansi16),
            Color::LightMagenta
        );
        assert_eq!(degrade(Color::Indexed(1), ColorMode::Ansi16), Color::Red);
        // A cube colour reaches the nearest ANSI colour through its sRGB value.
        assert_eq!(
            degrade(Color::Indexed(196), ColorMode::Ansi16),
            Color::LightRed
        );
        assert_eq!(degrade(Color::Reset, ColorMode::Ansi16), Color::Reset);
        assert_eq!(degrade(Color::Reset, ColorMode::Ansi256), Color::Reset);
        assert!(ColorMode::TrueColor.can_blend() && ColorMode::Ansi256.can_blend());
        assert!(!ColorMode::Ansi16.can_blend() && !ColorMode::NoColor.can_blend());
    }
}
