//! The resolved theme: every token's colour, loaded from a theme JSON value (the host sends it in `host.meta`) with
//! the embedded `octocode-dark` as the default.
//!
//! Loads hex, `oklch()`/`okhsl()`, 256-palette integers, `""` (terminal default), `vars`
//! references and fallbacks, degrades every colour to the terminal's colour mode, and resolves what the TypeScript
//! `Theme` class resolves: terminal-default tokens, faint tokens (mixed 0.4 toward the background, SGR dim),
//! appearance detection, static gradients, tool bands and surface fills. Components use only `theme.fg(Token::X)`,
//! `theme.bg(..)`, `theme.style(..)` and `theme.rgb(..)`, never literal colours. Gradients, lights and glyphs
//! live in the submodules.
//!
//! The host resolves the theme (its setting, the light/dark pair, the system theme) and sends the theme object plus
//! two optional keys the Node `Theme` takes from its own state: `dim` (foreground tokens drawn faint) and
//! `terminal` (`{foreground, background, appearance}`: the colours the terminal reported and its light/dark report).
//! `Theme::from_host` loads `host.meta.theme`. Rust never reads a setting.
//!
//! Everything a frame would otherwise recompute is resolved once per theme (`build`): the degraded colours, the
//! static gradients and the brand spinner styles.

pub mod ansi16;
pub mod color_mode;
#[cfg(test)]
mod contrast;
pub mod effects;
pub mod glyphs;
pub mod oklab;
pub mod state;
pub mod tokens;

use std::collections::{BTreeMap, HashSet};
use std::fmt;

use ratatui::style::{Color, Modifier, Style};
use ratatui::text::Span;
use serde_json::Value;

pub use color_mode::ColorMode;
pub use oklab::Rgb;
pub use tokens::{Slot, Token};

use effects::{BrandRamp, Gradient, Layer, Shape};
use oklab::{
    indexed_to_rgb, mix_oklch, mix_srgb, parse_osc_color, rgb_to_oklch, terminal_is_light,
};

/// The built-in default theme, the same file the TypeScript UI ships.
const OCTOCODE_DARK: &str =
    include_str!("../../../packages/coding-agent/src/theme/octocode-dark.json");

/// Every built-in theme file, by name (the tests check each resolves; the host resolves the theme the user picked).
const BUILTIN_THEMES: [(&str, &str); 7] = [
    (
        "dark",
        include_str!("../../../packages/coding-agent/src/theme/dark.json"),
    ),
    (
        "light",
        include_str!("../../../packages/coding-agent/src/theme/light.json"),
    ),
    ("octocode-dark", OCTOCODE_DARK),
    (
        "octocode-light",
        include_str!("../../../packages/coding-agent/src/theme/octocode-light.json"),
    ),
    (
        "octocode-colorblind",
        include_str!("../../../packages/coding-agent/src/theme/octocode-colorblind.json"),
    ),
    (
        "octocode-colorblind-light",
        include_str!("../../../packages/coding-agent/src/theme/octocode-colorblind-light.json"),
    ),
    (
        "octocode-ansi",
        include_str!("../../../packages/coding-agent/src/theme/octocode-ansi.json"),
    ),
];

/// The names of the built-in themes.
#[cfg(test)]
pub fn builtin_theme_names() -> Vec<&'static str> {
    BUILTIN_THEMES.iter().map(|(name, _)| *name).collect()
}

/// `dark` or `light`: the wire's type, so the store, the theme and the host name the appearance once.
pub use crate::protocol::Appearance;

/// The foreground and background guessed when the terminal has not reported its colours (`GUESSED_DEFAULT_COLORS`).
fn guessed_defaults(appearance: Appearance) -> (Rgb, Rgb) {
    match appearance {
        Appearance::Dark => (Rgb(0xe5, 0xe5, 0xe7), Rgb(0, 0, 0)),
        Appearance::Light => (Rgb(0, 0, 0), Rgb(255, 255, 255)),
    }
}

/// The terminal background to keep contrast against while the terminal has not reported one: the lighter of the dark
/// and the darker of the light terminals in common use, so a pass here holds on plain black and white as well.
pub fn contrast_reference(appearance: Appearance) -> Rgb {
    match appearance {
        Appearance::Dark => Rgb(0x1e, 0x1e, 0x1e),
        Appearance::Light => Rgb(0xf0, 0xf0, 0xf0),
    }
}

/// The key semantic tokens take their hand-picked ANSI colour in 16 colours (`ansi16::reduce`).
fn pin_ansi16(raw: &[ThemeColor], colors: &mut [Color], appearance: Appearance) {
    for &token in Token::ALL {
        let rgb = match raw[token.index()] {
            ThemeColor::Rgb(rgb) => Some(rgb),
            ThemeColor::Indexed(index) if index >= 16 => Some(indexed_to_rgb(index)),
            _ => None,
        };
        if let Some(rgb) = rgb
            && let Some(index) = ansi16::reduce(token, rgb, appearance)
        {
            colors[token.index()] = color_mode::degrade(Color::Indexed(index), ColorMode::Ansi16);
        }
    }
}

/// Surface tokens that must stay visually distinct from the terminal background in 256-colour mode.
const SEPARATED_SURFACES: [Token; 4] = [
    Token::SelectedBg,
    Token::UserMessageBg,
    Token::CustomMessageBg,
    Token::SearchMatchBg,
];

/// Ensures painted surface bands in 256-colour mode never collapse onto the terminal background index or within
/// `SURFACE_MIN_DELTA_L` lightness of it.
fn separate_surfaces_ansi256(raw: &[ThemeColor], colors: &mut [Color], terminal_background: Rgb) {
    for token in SEPARATED_SURFACES {
        if let ThemeColor::Rgb(rgb) = raw[token.index()] {
            colors[token.index()] =
                Color::Indexed(oklab::rgb_to_ansi256_surface(rgb, terminal_background));
        }
    }
}

/// Enforces WCAG contrast floors for every foreground token against the terminal background and every band in
/// `Token::bands()`. In `Ansi256`, picks the OKLab-nearest palette entry (`16..=255`) that holds; in `TrueColor`,
/// preserves OKLCH hue/chroma while shifting lightness by the minimum amount needed (no-op when contrast already holds).
fn keep_readable(
    raw: &[ThemeColor],
    colors: &mut [Color],
    mode: ColorMode,
    terminal_background: Rgb,
) {
    let band_rgb = |colors: &[Color], band: Token| match raw[band.index()] {
        ThemeColor::Default => None,
        _ => color_mode::color_rgb(colors[band.index()]),
    };
    for &token in Token::ALL {
        if token.slot() != Slot::Foreground {
            continue;
        }
        let ThemeColor::Rgb(rgb) = raw[token.index()] else {
            continue;
        };
        if token.is_lane() {
            continue;
        }
        let floor = token.contrast_floor();
        let mut against: Vec<(Rgb, f64)> = token
            .bands()
            .iter()
            .filter_map(|band| band_rgb(colors, *band))
            .map(|band| (band, floor))
            .collect();
        if !token.is_band_text() {
            against.push((terminal_background, floor));
        }
        if !against.is_empty() {
            colors[token.index()] = match mode {
                ColorMode::Ansi256 => Color::Indexed(oklab::rgb_to_ansi256_readable(rgb, &against)),
                ColorMode::TrueColor => {
                    let adjusted = oklab::rgb_readable(rgb, &against);
                    Color::Rgb(adjusted.0, adjusted.1, adjusted.2)
                }
                ColorMode::Ansi16 | ColorMode::NoColor => colors[token.index()],
            };
        }
    }
}

/// The palette colours asked for (OSC 4).
pub const PALETTE_SIZE: usize = 16;

/// The terminal's own colours as far as it reported them: the default foreground and background (OSC 10 and 11), the
/// palette only when all 16 arrived (OSC 4), and its light/dark report (DEC 2031, or the host's `COLORFGBG`
/// reading), which decides only while no background is known. The store owns the probed value; the theme resolves
/// against it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct TerminalColors {
    pub foreground: Option<Rgb>,
    pub background: Option<Rgb>,
    pub palette: Option<[Rgb; PALETTE_SIZE]>,
    pub scheme: Option<Appearance>,
}

impl TerminalColors {
    /// Dark or light as far as the terminal says: the background decides (`detectTerminalTheme` without the
    /// environment), then the report; `None` when neither is known.
    pub fn detected(&self) -> Option<Appearance> {
        match self.background {
            Some(background) if terminal_is_light(background, self.foreground) => {
                Some(Appearance::Light)
            }
            Some(_) => Some(Appearance::Dark),
            None => self.scheme,
        }
    }

    /// `detected`, else dark: what a theme without its own appearance draws with.
    pub fn appearance(&self) -> Appearance {
        self.detected().unwrap_or(Appearance::Dark)
    }

    /// What the host is told (`hello.terminal.colors`, `terminal.appearance.colors`), as `#rrggbb`; none when the
    /// terminal answered no colour. The host builds the system theme from them (`setTerminalColors`).
    pub fn wire(&self) -> Option<crate::protocol::TerminalColorsWire> {
        (self.foreground.is_some() || self.background.is_some() || self.palette.is_some()).then(
            || crate::protocol::TerminalColorsWire {
                foreground: self.foreground.map(Rgb::to_hex),
                background: self.background.map(Rgb::to_hex),
                palette: self
                    .palette
                    .map(|palette| palette.iter().map(|color| color.to_hex()).collect()),
            },
        )
    }
}

fn parse_appearance(value: Option<&str>) -> Option<Appearance> {
    match value {
        Some("light") => Some(Appearance::Light),
        Some("dark") => Some(Appearance::Dark),
        _ => None,
    }
}

/// A colour as a theme value resolves it, before degradation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ThemeColor {
    /// `""`: the terminal's own colour.
    #[default]
    Default,
    Rgb(Rgb),
    /// A 256-palette index.
    Indexed(u8),
}

/// Whether a ratatui `Color` is explicitly set (anything other than `Color::Reset`).
pub const fn is_set_color(color: Color) -> bool {
    !matches!(color, Color::Reset)
}

impl ThemeColor {
    fn to_color(self) -> Color {
        match self {
            Self::Default => Color::Reset,
            Self::Rgb(rgb) => Color::Rgb(rgb.0, rgb.1, rgb.2),
            Self::Indexed(index) => Color::Indexed(index),
        }
    }
}

/// Why a theme value could not be loaded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ThemeError {
    /// The value has no `colors` object.
    NoColors,
    /// Tokens without a fallback that the theme does not define.
    Missing(Vec<String>),
    /// `Circular variable reference detected: <name>`.
    CircularVar(String),
    /// `Variable reference not found: <name>`.
    UnknownVar(String),
    /// `Invalid color value: <value>` (`parseColor`); `token` says which token it was for.
    InvalidColor { token: String, value: String },
    /// A theme name with `/`, which the automatic light/dark setting reserves.
    InvalidName(String),
}

impl fmt::Display for ThemeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NoColors => write!(f, "expected an object with a \"colors\" map"),
            Self::Missing(tokens) => {
                let mut sorted = tokens.clone();
                sorted.sort();
                write!(f, "Missing required color tokens:")?;
                for token in &sorted {
                    write!(f, "\n  - {token}")?;
                }
                write!(
                    f,
                    "\n\nPlease add these colors to your theme's \"colors\" object.\nSee the built-in themes (dark.json, light.json) for reference values."
                )
            }
            Self::CircularVar(name) => write!(f, "Circular variable reference detected: {name}"),
            Self::UnknownVar(name) => write!(f, "Variable reference not found: {name}"),
            Self::InvalidColor { value, .. } => write!(f, "Invalid color value: {value}"),
            Self::InvalidName(name) => write!(
                f,
                "Invalid theme name \"{name}\": theme names cannot contain \"/\" because it is reserved for automatic light/dark theme settings."
            ),
        }
    }
}

impl std::error::Error for ThemeError {}

/// Resolved tokens plus the colour mode they are drawn in.
#[derive(Debug, Clone, PartialEq)]
pub struct Theme {
    pub name: String,
    pub appearance: Appearance,
    pub mode: ColorMode,
    raw: Vec<ThemeColor>,
    colors: Vec<Color>,
    /// Every token as an sRGB colour: terminal-default tokens take the terminal colours, faint tokens are mixed
    /// toward the background (`Theme.colors`).
    concrete: Vec<Rgb>,
    /// Foreground tokens drawn faint.
    dim: Vec<bool>,
    /// The appearance the theme declares or its colours show; `None` follows the terminal.
    own_appearance: Option<Appearance>,
    terminal: TerminalColors,
    /// Built once per theme.
    selected: Option<Gradient>,
    rule: Option<Gradient>,
    search_match: Option<Gradient>,
    /// Pre-computed `BrandRamp` styles for 10-frame (`Braille`/`Snake`), 8-frame (`Orbit`), 6-frame (`Pulse`) and
    /// 4-frame (`Sparkle`/`Phase`/ASCII) loader families.
    brand_spinner: Vec<Style>,
    brand_spinner_orbit: Vec<Style>,
    brand_spinner_pulse: Vec<Style>,
    brand_spinner_ascii: Vec<Style>,
    /// Pre-baked 9-level thinking shimmer LUT (`ThinkingText` -> `Accent`); `None` when colours cannot blend.
    shimmer_thinking: Option<[Color; 9]>,
}

impl Default for Theme {
    fn default() -> Self {
        Self::octocode_dark(ColorMode::TrueColor)
    }
}

fn resolve_value(
    value: &Value,
    vars: &BTreeMap<String, Value>,
    seen: &mut HashSet<String>,
    token: &str,
) -> Result<ThemeColor, ThemeError> {
    match value {
        Value::Number(number) => match number.as_u64() {
            Some(index) if index <= 255 => Ok(ThemeColor::Indexed(index as u8)),
            _ => Err(ThemeError::InvalidColor {
                token: token.to_string(),
                value: number.to_string(),
            }),
        },
        Value::String(text) if text.is_empty() => Ok(ThemeColor::Default),
        Value::String(text) if text.starts_with('#') => Rgb::from_hex(text)
            .map(ThemeColor::Rgb)
            .ok_or_else(|| ThemeError::InvalidColor {
                token: token.to_string(),
                value: text.clone(),
            }),
        Value::String(text) if is_function_color(text) => oklab::parse_css_color(text)
            .map(ThemeColor::Rgb)
            .ok_or_else(|| ThemeError::InvalidColor {
                token: token.to_string(),
                value: text.clone(),
            }),
        Value::String(name) => {
            if !seen.insert(name.clone()) {
                return Err(ThemeError::CircularVar(name.clone()));
            }
            let target = vars
                .get(name)
                .ok_or_else(|| ThemeError::UnknownVar(name.clone()))?;
            resolve_value(target, vars, seen, token)
        }
        other => Err(ThemeError::InvalidColor {
            token: token.to_string(),
            value: other.to_string(),
        }),
    }
}

fn is_function_color(text: &str) -> bool {
    let lower = text.trim_start().to_ascii_lowercase();
    lower.starts_with("oklch(") || lower.starts_with("okhsl(")
}

/// Dark or light from the lightness of a theme's own colours (`detectAppearance`): the average OKLab lightness of
/// its concrete foregrounds against its concrete backgrounds. Palette colours 0-15 follow the user's palette and say
/// nothing about the theme.
fn detect_appearance(foregrounds: &[Rgb], backgrounds: &[Rgb]) -> Option<Appearance> {
    let average = |colors: &[Rgb]| -> Option<f64> {
        if colors.is_empty() {
            None
        } else {
            Some(colors.iter().map(|c| rgb_to_oklch(*c).l).sum::<f64>() / colors.len() as f64)
        }
    };
    let dark_or_light = |dark: bool| {
        if dark {
            Appearance::Dark
        } else {
            Appearance::Light
        }
    };
    match (average(foregrounds), average(backgrounds)) {
        (Some(fg), Some(bg)) => Some(dark_or_light(bg < fg)),
        (None, Some(bg)) => Some(dark_or_light(bg < 0.5)),
        (Some(fg), None) => Some(dark_or_light(fg > 0.5)),
        (None, None) => None,
    }
}

/// How much a faint token is mixed toward the background.
const DIM_MIX: f32 = 0.4;

impl Theme {
    /// The embedded `octocode-dark` theme. Never fails: a broken embedded file (a build bug, caught by a test)
    /// falls back to terminal default colours.
    pub fn octocode_dark(mode: ColorMode) -> Self {
        serde_json::from_str::<Value>(OCTOCODE_DARK)
            .ok()
            .and_then(|value| Self::from_json(&value, mode).ok())
            .unwrap_or_else(|| Self::plain(mode))
    }

    /// A built-in theme by name (`dark`, `light`, `octocode-dark`, `octocode-light`, `octocode-colorblind`,
    /// `octocode-colorblind-light`, `octocode-ansi`).
    pub fn builtin(name: &str, mode: ColorMode) -> Option<Self> {
        let (_, source) = BUILTIN_THEMES.iter().find(|(known, _)| *known == name)?;
        let value = serde_json::from_str::<Value>(source).ok()?;
        Self::from_json(&value, mode).ok()
    }

    /// Every token at the terminal default colour.
    pub fn plain(mode: ColorMode) -> Self {
        Self::build(
            "plain".to_string(),
            Some(Appearance::Dark),
            mode,
            vec![ThemeColor::Default; Token::COUNT],
            vec![false; Token::COUNT],
            TerminalColors::default(),
        )
    }

    /// Loads a theme JSON value (`name`, `appearance`, `vars`, `colors`, and the optional `dim` and `terminal`).
    pub fn from_json(value: &Value, mode: ColorMode) -> Result<Self, ThemeError> {
        Self::load(value, mode, None, None)
    }

    /// Loads `host.meta.theme`: the host's resolved `colors` (every token as `#rrggbb`, `vars` already resolved by
    /// `getResolvedThemeColors`; WIRE.md 4.2), named by the host's `name` and taking its `appearance`.
    pub fn from_host(
        host: &crate::protocol::HostTheme,
        mode: ColorMode,
    ) -> Result<Self, ThemeError> {
        let name = (!host.name.is_empty()).then_some(host.name.as_str());
        let appearance = parse_appearance(host.appearance.as_deref());
        // The host's resolved colours with its faint and terminal-default tokens (`HostTheme::theme_json`).
        Self::load(&host.theme_json(), mode, name, appearance)
    }

    fn load(
        value: &Value,
        mode: ColorMode,
        host_name: Option<&str>,
        host_appearance: Option<Appearance>,
    ) -> Result<Self, ThemeError> {
        for name in [value.get("name").and_then(Value::as_str), host_name]
            .into_iter()
            .flatten()
        {
            if name.contains('/') {
                return Err(ThemeError::InvalidName(name.to_string()));
            }
        }
        let colors = value
            .get("colors")
            .and_then(Value::as_object)
            .ok_or(ThemeError::NoColors)?;
        let vars: BTreeMap<String, Value> = value
            .get("vars")
            .and_then(Value::as_object)
            .map(|vars| {
                vars.iter()
                    .map(|(key, value)| (key.clone(), value.clone()))
                    .collect()
            })
            .unwrap_or_default();
        let mut raw: Vec<Option<ThemeColor>> = vec![None; Token::COUNT];
        let mut missing = Vec::new();
        for token in Token::ALL {
            match colors.get(token.name()) {
                Some(entry) => {
                    let mut seen = HashSet::new();
                    raw[token.index()] =
                        Some(resolve_value(entry, &vars, &mut seen, token.name())?);
                }
                None if token.fallback().is_some() => {}
                None => missing.push(token.name().to_string()),
            }
        }
        if !missing.is_empty() {
            return Err(ThemeError::Missing(missing));
        }
        let raw: Vec<ThemeColor> = Token::ALL
            .iter()
            .map(|token| {
                raw[token.index()]
                    .or_else(|| token.fallback().and_then(|fallback| raw[fallback.index()]))
                    .unwrap_or_default()
            })
            .collect();
        let declared =
            parse_appearance(value.get("appearance").and_then(Value::as_str)).or(host_appearance);
        let own_appearance = declared.or_else(|| {
            let (mut foregrounds, mut backgrounds) = (Vec::new(), Vec::new());
            for token in Token::ALL {
                let rgb = match raw[token.index()] {
                    ThemeColor::Rgb(rgb) => rgb,
                    ThemeColor::Indexed(index) if index >= 16 => indexed_to_rgb(index),
                    _ => continue,
                };
                match token.slot() {
                    Slot::Foreground => foregrounds.push(rgb),
                    Slot::Background => backgrounds.push(rgb),
                }
            }
            detect_appearance(&foregrounds, &backgrounds)
        });
        let mut dim = vec![false; Token::COUNT];
        if let Some(names) = value.get("dim").and_then(Value::as_array) {
            for token in names
                .iter()
                .filter_map(Value::as_str)
                .filter_map(Token::from_name)
            {
                if token.slot() == Slot::Foreground {
                    dim[token.index()] = true;
                }
            }
        }
        let channel = |key: &str| {
            value
                .get("terminal")
                .and_then(|terminal| terminal.get(key))
                .and_then(Value::as_str)
                .and_then(|text| Rgb::from_hex(text).or_else(|| parse_osc_color(text)))
        };
        let terminal = TerminalColors {
            foreground: channel("foreground"),
            background: channel("background"),
            palette: None,
            scheme: parse_appearance(
                value
                    .get("terminal")
                    .and_then(|terminal| terminal.get("appearance"))
                    .and_then(Value::as_str),
            ),
        };
        let name = host_name
            .or_else(|| value.get("name").and_then(Value::as_str))
            .unwrap_or("custom")
            .to_string();
        Ok(Self::build(name, own_appearance, mode, raw, dim, terminal))
    }

    fn build(
        name: String,
        own_appearance: Option<Appearance>,
        mode: ColorMode,
        raw: Vec<ThemeColor>,
        dim: Vec<bool>,
        terminal: TerminalColors,
    ) -> Self {
        let appearance = own_appearance.unwrap_or_else(|| terminal.appearance());
        let guess = guessed_defaults(appearance);
        let foreground = terminal.foreground.unwrap_or(guess.0);
        let background = terminal.background.unwrap_or(guess.1);
        let concrete = Token::ALL
            .iter()
            .map(|token| {
                let rgb = match raw[token.index()] {
                    ThemeColor::Rgb(rgb) => rgb,
                    ThemeColor::Indexed(index) => indexed_to_rgb(index),
                    ThemeColor::Default => match token.slot() {
                        Slot::Foreground => foreground,
                        Slot::Background => background,
                    },
                };
                if dim[token.index()] {
                    mix_oklch(rgb, background, DIM_MIX)
                } else {
                    rgb
                }
            })
            .collect();
        let mut colors: Vec<Color> = raw
            .iter()
            .map(|color| color_mode::degrade(color.to_color(), mode))
            .collect();
        if mode == ColorMode::Ansi16 {
            pin_ansi16(&raw, &mut colors, appearance);
        }
        if mode == ColorMode::Ansi256 {
            separate_surfaces_ansi256(&raw, &mut colors, background);
        }
        if mode == ColorMode::Ansi256
            || (mode == ColorMode::TrueColor
                && (terminal.background.is_some() || terminal.foreground.is_some()))
        {
            let reference = terminal
                .background
                .unwrap_or_else(|| contrast_reference(appearance));
            keep_readable(&raw, &mut colors, mode, reference);
        }
        let mut dim = dim;
        if mode == ColorMode::NoColor || colors[Token::Dim.index()] == Color::Reset {
            dim[Token::Dim.index()] = true;
        }
        let mut theme = Self {
            name,
            appearance,
            mode,
            raw,
            colors,
            concrete,
            dim,
            own_appearance,
            terminal,
            selected: None,
            rule: None,
            search_match: None,
            brand_spinner: Vec::new(),
            brand_spinner_orbit: Vec::new(),
            brand_spinner_pulse: Vec::new(),
            brand_spinner_ascii: Vec::new(),
            shimmer_thinking: None,
        };
        theme.selected = theme.build_selected_gradient();
        theme.rule = theme.build_rule_gradient();
        theme.search_match = theme.build_search_match_gradient();
        let ramp = BrandRamp::from_theme(&theme);
        let styles = |count: usize| {
            (0..count)
                .map(|index| ramp.frame_style(index, count))
                .collect::<Vec<_>>()
        };
        theme.brand_spinner = styles(glyphs::SPINNER.len());
        theme.brand_spinner_orbit = styles(glyphs::ORBIT.len());
        theme.brand_spinner_pulse = styles(glyphs::PULSE.len());
        theme.brand_spinner_ascii = styles(glyphs::SPINNER_ASCII.len());
        theme.shimmer_thinking = theme.build_shimmer_thinking();
        theme
    }

    fn rebuild(&self, mode: ColorMode, terminal: TerminalColors) -> Self {
        Self::build(
            self.name.clone(),
            self.own_appearance,
            mode,
            self.raw.clone(),
            self.dim.clone(),
            terminal,
        )
    }

    /// The same theme drawn in another colour mode.
    #[cfg(test)]
    pub fn with_mode(&self, mode: ColorMode) -> Self {
        self.rebuild(mode, self.terminal)
    }

    /// The same theme with the terminal's reported default colours (OSC 10 and 11): terminal-default tokens, faint
    /// tokens, bands and gradients follow them, and a theme without its own appearance follows the background.
    pub fn with_terminal_colors(&self, foreground: Option<Rgb>, background: Option<Rgb>) -> Self {
        self.rebuild(
            self.mode,
            TerminalColors {
                foreground,
                background,
                palette: self.terminal.palette,
                scheme: self.terminal.scheme,
            },
        )
    }

    /// The same theme with the terminal's light/dark report (DEC 2031): a theme without its own appearance follows it
    /// while the terminal has not reported its background.
    #[cfg(test)]
    pub fn with_terminal_scheme(&self, scheme: Option<Appearance>) -> Self {
        self.rebuild(
            self.mode,
            TerminalColors {
                scheme,
                ..self.terminal
            },
        )
    }

    /// The terminal colours and report the theme resolves against.
    #[cfg(test)]
    pub fn terminal(&self) -> TerminalColors {
        self.terminal
    }

    /// Degrades an sRGB colour to this theme's active `ColorMode` (OKLab perceptual nearest in 256/16-colour,
    /// `Color::Reset` under `NO_COLOR`).
    pub fn degrade_rgb(&self, rgb: Rgb) -> Color {
        color_mode::degrade(Color::Rgb(rgb.0, rgb.1, rgb.2), self.mode)
    }

    /// The token's colour, degraded to the colour mode.
    pub fn color(&self, token: Token) -> Color {
        self.colors
            .get(token.index())
            .copied()
            .unwrap_or(Color::Reset)
    }

    /// A foreground token's colour.
    pub fn fg(&self, token: Token) -> Color {
        self.color(token)
    }

    /// A background token's colour.
    pub fn bg(&self, token: Token) -> Color {
        self.color(token)
    }

    /// A style that paints `token` in its slot (foreground or background). Faint tokens add the dim attribute, which
    /// still applies without colour.
    pub fn style(&self, token: Token) -> Style {
        let color = self.color(token);
        let mut style = Style::default();
        if color != Color::Reset {
            style = match token.slot() {
                Slot::Foreground => style.fg(color),
                Slot::Background => style.bg(color),
            };
        }
        if self.is_dim(token) {
            style = style.add_modifier(Modifier::DIM);
        }
        style
    }

    /// `style(token)` plus bold.
    pub fn bold(&self, token: Token) -> Style {
        self.style(token).add_modifier(Modifier::BOLD)
    }

    /// The token's sRGB value before degradation, for gradient math; `None` for the terminal default or a palette
    /// index.
    #[cfg(test)]
    pub fn rgb(&self, token: Token) -> Option<Rgb> {
        match self.raw.get(token.index()) {
            Some(ThemeColor::Rgb(rgb)) => Some(*rgb),
            _ => None,
        }
    }

    /// The resolved value before degradation.
    pub fn raw(&self, token: Token) -> ThemeColor {
        self.raw.get(token.index()).copied().unwrap_or_default()
    }

    /// The token as a concrete sRGB colour (`Theme.colors[token]`): a terminal-default token is the terminal's colour,
    /// a palette index its sRGB value, a faint token mixed toward the background.
    pub fn concrete(&self, token: Token) -> Rgb {
        self.concrete
            .get(token.index())
            .copied()
            .unwrap_or_default()
    }

    /// The terminal's default foreground and background: as reported, else guessed from the appearance.
    pub fn terminal_defaults(&self) -> (Rgb, Rgb) {
        let guess = guessed_defaults(self.appearance);
        (
            self.terminal.foreground.unwrap_or(guess.0),
            self.terminal.background.unwrap_or(guess.1),
        )
    }

    /// Whether the token is drawn faint.
    pub fn is_dim(&self, token: Token) -> bool {
        self.dim.get(token.index()).copied().unwrap_or(false)
    }

    /// Whether the background token paints a band: false for a terminal-default token and without colour.
    pub fn paints_background(&self, token: Token) -> bool {
        self.mode != ColorMode::NoColor && self.raw(token) != ThemeColor::Default
    }

    /// The concrete colour of a token that can blend: not a palette index (which follows the terminal's palette),
    /// and only in colour modes that support blending (`TrueColor` and `Ansi256`).
    pub(crate) fn blendable(&self, token: Token) -> Option<Rgb> {
        if !self.mode.can_blend() {
            return None;
        }
        match self.raw(token) {
            ThemeColor::Indexed(_) => None,
            _ => Some(self.concrete(token)),
        }
    }

    /// Blends `color` into `base` by `amount` in sRGB and degrades to the active `ColorMode`.
    pub fn tint_rgb(&self, base: Rgb, color: Rgb, amount: f32) -> Color {
        self.degrade_rgb(mix_srgb(base, color, amount))
    }

    /// Prompt editor border token for the active model thinking level: `ThinkingOff..ThinkingMax` when known,
    /// and `Token::Accent` when unset (Q1 default).
    pub fn prompt_border_token(thinking_level: Option<&crate::protocol::ThinkingLevel>) -> Token {
        thinking_level
            .and_then(Token::for_thinking_level)
            .unwrap_or(Token::Accent)
    }

    fn build_shimmer_thinking(&self) -> Option<[Color; 9]> {
        let base = self.blendable(Token::ThinkingText)?;
        let peak = self.blendable(Token::Accent)?;
        Some(effects::build_shimmer_lut(base, peak, self.mode))
    }

    /// Pre-baked 9-level thinking shimmer colour LUT (`None` when colours cannot blend).
    pub fn shimmer_colors(&self) -> Option<&[Color; 9]> {
        self.shimmer_thinking.as_ref()
    }

    // -----------------------------------------------------------------------------------------------------------
    // Static gradients (theme/gradients.ts)
    // -----------------------------------------------------------------------------------------------------------

    fn build_selected_gradient(&self) -> Option<Gradient> {
        let from = self.blendable(Token::Accent)?;
        let to = mix_oklch(from, self.concrete(Token::Text), 0.45);
        Gradient::new(from, to, self.mode, Layer::Foreground, Shape::Linear)
    }

    fn build_rule_gradient(&self) -> Option<Gradient> {
        let border = self.blendable(Token::Border)?;
        let from = mix_oklch(border, self.terminal_defaults().1, 0.55);
        Gradient::new(from, border, self.mode, Layer::Foreground, Shape::Center)
    }

    fn build_search_match_gradient(&self) -> Option<Gradient> {
        if !self.paints_background(Token::SearchMatchBg) {
            return None;
        }
        let from = self.blendable(Token::SearchMatchBg)?;
        let to = mix_oklch(from, self.concrete(Token::Accent), 0.3);
        Gradient::new(from, to, self.mode, Layer::Background, Shape::Center)
    }

    /// The selected row's gradient: the accent fading toward the text colour along the row.
    pub fn selected_gradient(&self) -> Option<&Gradient> {
        self.selected.as_ref()
    }

    /// A neutral rule: `border` in the middle, softening toward the terminal background at both ends.
    pub fn rule_gradient(&self) -> Option<&Gradient> {
        self.rule.as_ref()
    }

    /// A transcript search match: a band that glows toward the accent in the middle. `None` when the theme does not
    /// paint `searchMatchBg`.
    pub fn search_match_gradient(&self) -> Option<&Gradient> {
        self.search_match.as_ref()
    }

    /// The style of frame `index` of a `count`-frame brand spinner (`spinnerFrames`), cached for 10-frame
    /// (`Braille`/`Snake`), 8-frame (`Orbit`), 6-frame (`Pulse`) and 4-frame (`Sparkle`/`Phase`/ASCII) sets.
    pub fn brand_spinner_style(&self, index: usize, count: usize) -> Style {
        let cached = if count == self.brand_spinner.len() {
            &self.brand_spinner
        } else if count == self.brand_spinner_orbit.len() {
            &self.brand_spinner_orbit
        } else if count == self.brand_spinner_pulse.len() {
            &self.brand_spinner_pulse
        } else if count == self.brand_spinner_ascii.len() {
            &self.brand_spinner_ascii
        } else {
            return BrandRamp::from_theme(self).frame_style(index, count);
        };
        cached
            .get(index % count.max(1))
            .copied()
            .unwrap_or_default()
    }

    /// The selected row's text on top of `base`: the gradient, else the flat accent.
    pub fn selected_spans(&self, text: &str, base: Style) -> Vec<Span<'static>> {
        match self.selected_gradient() {
            Some(gradient) => gradient.spans(text, base),
            None => vec![Span::styled(
                text.to_string(),
                base.patch(self.style(Token::Accent)),
            )],
        }
    }

    /// A neutral rule: the gradient, else the flat `border` colour.
    pub fn rule_spans(&self, text: &str) -> Vec<Span<'static>> {
        match self.rule_gradient() {
            Some(gradient) => gradient.spans(text, Style::default()),
            None => vec![Span::styled(text.to_string(), self.style(Token::Border))],
        }
    }

    // -----------------------------------------------------------------------------------------------------------
    // Tool bands and surface fills (theme/bands.ts); both are off by default
    // -----------------------------------------------------------------------------------------------------------

    /// The background of a tool band. A theme that declares its own band colour keeps it. Otherwise, with bands on
    /// (`terminal.toolBands`), the band is the state colour alpha-blended on the terminal background.
    pub fn tool_band(&self, band: ToolBand, enabled: bool) -> Style {
        let (token, source, alpha) = match band {
            ToolBand::Pending => (Token::ToolPendingBg, Token::Muted, [0.06, 0.08]),
            ToolBand::Success => (Token::ToolSuccessBg, Token::Success, [0.06, 0.08]),
            ToolBand::Error => (Token::ToolErrorBg, Token::Error, [0.06, 0.08]),
        };
        if self.paints_background(token) || !enabled || self.mode == ColorMode::NoColor {
            return self.style(token);
        }
        self.blended_fill(source, alpha)
    }

    /// The background of a message panel. Off (the default) the theme's own panel colour paints; on
    /// (`terminal.surfaceFills`) it is a quiet tint blended on the terminal background.
    pub fn surface_fill(&self, kind: SurfaceFill, enabled: bool) -> Style {
        let (token, source, alpha) = match kind {
            SurfaceFill::User => (Token::UserMessageBg, Token::Text, [0.06, 0.05]),
            SurfaceFill::Custom => (Token::CustomMessageBg, Token::Accent, [0.08, 0.08]),
        };
        if !enabled || self.mode == ColorMode::NoColor {
            return self.style(token);
        }
        self.blended_fill(source, alpha)
    }

    /// `source` blended into the terminal background by `alpha` (`[dark, light]`), as a background style.
    fn blended_fill(&self, source: Token, alpha: [f32; 2]) -> Style {
        let amount = match self.appearance {
            Appearance::Dark => alpha[0],
            Appearance::Light => alpha[1],
        };
        let fill = mix_srgb(self.terminal_defaults().1, self.concrete(source), amount);
        Style::default().bg(color_mode::degrade(
            Color::Rgb(fill.0, fill.1, fill.2),
            self.mode,
        ))
    }
}

/// Which tool state a band marks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToolBand {
    Pending,
    Success,
    Error,
}

/// The message panels that can take a blended fill.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SurfaceFill {
    User,
    Custom,
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::buffer::Buffer;
    use ratatui::layout::Rect;
    use ratatui::text::Line;
    use ratatui::widgets::Widget;
    use serde_json::json;

    const MODES: [ColorMode; 4] = [
        ColorMode::TrueColor,
        ColorMode::Ansi256,
        ColorMode::Ansi16,
        ColorMode::NoColor,
    ];

    fn all_default_theme(extra: Value) -> Theme {
        all_default_theme_with(&[], extra)
    }

    fn all_default_theme_with(overrides: &[(&str, &str)], extra: Value) -> Theme {
        let mut colors = serde_json::Map::new();
        for token in Token::ALL {
            colors.insert(token.name().to_string(), json!(""));
        }
        for (name, color) in overrides {
            colors.insert((*name).to_string(), json!(color));
        }
        let mut value = json!({ "name": "t", "colors": colors });
        if let (Some(target), Some(source)) = (value.as_object_mut(), extra.as_object()) {
            for (key, entry) in source {
                target.insert(key.clone(), entry.clone());
            }
        }
        Theme::from_json(&value, ColorMode::TrueColor).unwrap_or_else(|error| panic!("{error}"))
    }

    #[test]
    fn loads_the_embedded_default_with_every_token() {
        let value: Value = serde_json::from_str(OCTOCODE_DARK).unwrap_or(Value::Null);
        let theme = Theme::from_json(&value, ColorMode::TrueColor);
        assert!(theme.is_ok(), "{theme:?}");
        let theme = Theme::default();
        assert_eq!(theme.name, "octocode-dark");
        assert_eq!(theme.fg(Token::Accent), Color::Rgb(0xC0, 0x84, 0xFC));
        assert_eq!(theme.fg(Token::Text), Color::Reset);
        assert_eq!(theme.fg(Token::ToolReason), Color::Rgb(0x5E, 0xEA, 0xD4));
        assert_eq!(theme.bg(Token::SelectedBg), Color::Rgb(0x24, 0x1E, 0x38));
        assert_eq!(theme.bg(Token::UserMessageBg), Color::Rgb(0x14, 0x19, 0x23));
        // Explicit design tokens declared by octocode-dark.json (fallbacks still apply for custom themes omitting them).
        assert_eq!(
            theme.fg(Token::ScrollbarTrack),
            Color::Rgb(0x6E, 0x76, 0x81)
        );
        assert_eq!(
            theme.fg(Token::ScrollbarThumb),
            Color::Rgb(0xA7, 0xB0, 0xBC)
        );
        assert_eq!(theme.bg(Token::SearchMatchBg), Color::Rgb(0x46, 0x35, 0x0E));
        assert_eq!(
            theme.fg(Token::SearchMatchText),
            Color::Rgb(0xE6, 0xED, 0xF3)
        );
        assert_eq!(theme.fg(Token::ThinkingMax), Color::Rgb(0xE8, 0x79, 0xF9));
    }

    #[test]
    fn resolves_vars_indices_and_reports_errors() {
        let mut colors = serde_json::Map::new();
        for token in Token::ALL {
            colors.insert(token.name().to_string(), json!("base"));
        }
        colors.insert("accent".to_string(), json!(13));
        let value = json!({ "name": "t", "vars": { "base": "alias", "alias": "#010203" }, "colors": colors });
        let theme = Theme::from_json(&value, ColorMode::TrueColor);
        assert!(theme.is_ok());
        if let Ok(theme) = theme {
            assert_eq!(theme.fg(Token::Accent), Color::Indexed(13));
            assert_eq!(theme.fg(Token::Border), Color::Rgb(1, 2, 3));
        }

        let circular = json!({ "vars": { "a": "b", "b": "a" }, "colors": { "accent": "a" } });
        assert_eq!(
            Theme::from_json(&circular, ColorMode::TrueColor),
            Err(ThemeError::CircularVar("a".to_string()))
        );
        let missing = json!({ "colors": { "accent": "#000000" } });
        assert!(matches!(
            Theme::from_json(&missing, ColorMode::TrueColor),
            Err(ThemeError::Missing(_))
        ));
        assert_eq!(
            Theme::from_json(&json!({}), ColorMode::TrueColor),
            Err(ThemeError::NoColors)
        );
        let unknown = json!({ "vars": {}, "colors": { "accent": "nowhere" } });
        assert_eq!(
            Theme::from_json(&unknown, ColorMode::TrueColor),
            Err(ThemeError::UnknownVar("nowhere".to_string()))
        );
    }

    #[test]
    fn error_texts_follow_the_typescript_messages() {
        let missing = Theme::from_json(
            &json!({ "colors": { "accent": "#000000" } }),
            ColorMode::TrueColor,
        );
        let text = missing
            .err()
            .map(|error| error.to_string())
            .unwrap_or_default();
        assert!(
            text.starts_with(
                "Missing required color tokens:\n  - bashMode\n  - border\n  - borderAccent"
            ),
            "{text}"
        );
        assert!(text.contains("Please add these colors to your theme's \"colors\" object."));
        assert!(
            text.ends_with("See the built-in themes (dark.json, light.json) for reference values.")
        );
        assert_eq!(
            ThemeError::CircularVar("a".to_string()).to_string(),
            "Circular variable reference detected: a"
        );
        assert_eq!(
            ThemeError::UnknownVar("a".to_string()).to_string(),
            "Variable reference not found: a"
        );
        let slash = json!({ "name": "a/b", "colors": {} });
        assert_eq!(
            Theme::from_json(&slash, ColorMode::TrueColor),
            Err(ThemeError::InvalidName("a/b".to_string()))
        );
        let bad = json!({ "colors": { "accent": "#12" } });
        let error = Theme::from_json(&bad, ColorMode::TrueColor);
        assert_eq!(
            error,
            Err(ThemeError::InvalidColor {
                token: "accent".to_string(),
                value: "#12".to_string()
            })
        );
        // `parseColor`'s text.
        assert_eq!(
            error.err().map(|error| error.to_string()).as_deref(),
            Some("Invalid color value: #12")
        );
        // A palette index past 255 is not a colour.
        let past = json!({ "colors": { "accent": 256 } });
        assert!(matches!(
            Theme::from_json(&past, ColorMode::TrueColor),
            Err(ThemeError::InvalidColor { .. })
        ));
    }

    #[test]
    fn every_builtin_theme_resolves_every_token_in_every_colour_mode() {
        for name in builtin_theme_names() {
            for mode in MODES {
                let Some(theme) = Theme::builtin(name, mode) else {
                    panic!("{name} failed to load in {mode:?}");
                };
                assert_eq!(theme.name, name);
                for token in Token::ALL {
                    let color = theme.color(*token);
                    match mode {
                        ColorMode::NoColor => assert_eq!(color, Color::Reset, "{name} {token:?}"),
                        ColorMode::Ansi16 => assert!(
                            !matches!(color, Color::Rgb(..)),
                            "{name} {token:?} {color:?} stays truecolor in 16 colours"
                        ),
                        ColorMode::Ansi256 => {
                            assert!(!matches!(color, Color::Rgb(..)), "{name} {token:?}");
                        }
                        ColorMode::TrueColor => {}
                    }
                    // Every token also has a concrete colour for gradient math.
                    let _ = theme.concrete(*token);
                }
            }
        }
        assert!(Theme::builtin("nope", ColorMode::TrueColor).is_none());
    }

    #[test]
    fn no_color_yields_no_colours() {
        let theme = Theme::octocode_dark(ColorMode::NoColor);
        assert!(
            Token::ALL
                .iter()
                .all(|token| theme.color(*token) == Color::Reset)
        );
        assert_eq!(theme.style(Token::Accent), Style::default());
        // Text attributes still apply without colour.
        assert!(
            theme
                .bold(Token::Accent)
                .add_modifier
                .contains(Modifier::BOLD)
        );
    }

    #[test]
    fn colours_degrade_to_the_mode() {
        let truecolor = Theme::octocode_dark(ColorMode::TrueColor);
        assert_eq!(truecolor.fg(Token::Accent), Color::Rgb(0xC0, 0x84, 0xFC));
        let rich = truecolor.with_mode(ColorMode::Ansi256);
        assert_eq!(rich.fg(Token::Accent), Color::Indexed(141));
        let basic = truecolor.with_mode(ColorMode::Ansi16);
        assert_eq!(basic.fg(Token::Accent), Color::LightMagenta);
        // The terminal default stays the default in every mode.
        assert_eq!(basic.fg(Token::Text), Color::Reset);
        assert_eq!(rich.mode, ColorMode::Ansi256);
        // The pre-degradation value stays available for gradient math.
        assert_eq!(basic.rgb(Token::Accent), Some(Rgb(0xC0, 0x84, 0xFC)));
    }

    #[test]
    fn the_ansi_theme_keeps_its_palette_indices() {
        let Some(theme) = Theme::builtin("octocode-ansi", ColorMode::Ansi16) else {
            panic!("the ansi theme loads");
        };
        for token in Token::ALL {
            assert!(
                !matches!(theme.color(*token), Color::Rgb(..)),
                "{token:?} is not an indexed or named colour"
            );
        }
        assert_eq!(theme.appearance, Appearance::Dark);
        assert_eq!(theme.rgb(Token::Accent), None);
    }

    #[test]
    fn oklch_and_okhsl_values_load() {
        let mut colors = serde_json::Map::new();
        for token in Token::ALL {
            colors.insert(token.name().to_string(), json!("oklch(70% 0.15 150)"));
        }
        colors.insert("accent".to_string(), json!("okhsl(262 14% 16%)"));
        let value = json!({ "name": "t", "colors": colors });
        let theme = Theme::from_json(&value, ColorMode::TrueColor).unwrap_or_default_for_test();
        assert_eq!(theme.fg(Token::Border), Color::Rgb(0x4c, 0xb8, 0x6a));
        assert_eq!(theme.fg(Token::Accent), Color::Rgb(0x21, 0x25, 0x2c));
        let bad = json!({ "name": "t", "colors": { "accent": "oklch(9 0 0)" } });
        assert!(matches!(
            Theme::from_json(&bad, ColorMode::TrueColor),
            Err(ThemeError::InvalidColor { .. })
        ));
    }

    trait ThemeResultExt {
        fn unwrap_or_default_for_test(self) -> Theme;
    }

    impl ThemeResultExt for Result<Theme, ThemeError> {
        fn unwrap_or_default_for_test(self) -> Theme {
            self.unwrap_or_else(|error| panic!("{error}"))
        }
    }

    #[test]
    fn appearance_comes_from_the_theme_or_its_colours() {
        let declared =
            |name: &str| Theme::builtin(name, ColorMode::TrueColor).map(|t| t.appearance);
        assert_eq!(declared("dark"), Some(Appearance::Dark));
        assert_eq!(declared("light"), Some(Appearance::Light));
        assert_eq!(declared("octocode-ansi"), Some(Appearance::Dark));
        // Detected from the lightness of the theme's own colours.
        assert_eq!(declared("octocode-dark"), Some(Appearance::Dark));
        assert_eq!(declared("octocode-light"), Some(Appearance::Light));
        assert_eq!(
            declared("octocode-colorblind-light"),
            Some(Appearance::Light)
        );
    }

    #[test]
    fn a_theme_without_colours_follows_the_terminal() {
        let theme = all_default_theme(json!({}));
        assert_eq!(theme.appearance, Appearance::Dark);
        assert_eq!(
            theme.terminal_defaults(),
            (Rgb(0xe5, 0xe5, 0xe7), Rgb(0, 0, 0))
        );
        let light = theme.with_terminal_colors(Some(Rgb(20, 20, 20)), Some(Rgb(250, 250, 250)));
        assert_eq!(light.appearance, Appearance::Light);
        assert_eq!(
            light.terminal_defaults(),
            (Rgb(20, 20, 20), Rgb(250, 250, 250))
        );
        // Terminal-default tokens take the terminal's colours.
        assert_eq!(light.concrete(Token::Text), Rgb(20, 20, 20));
        assert_eq!(light.concrete(Token::SelectedBg), Rgb(250, 250, 250));
        // The displayed colour stays the terminal default.
        assert_eq!(light.fg(Token::Text), Color::Reset);
    }

    #[test]
    fn the_host_can_send_the_terminal_colours_and_dim_tokens() {
        let theme = all_default_theme_with(
            &[("muted", "#808080"), ("dim", "#ffffff")],
            json!({
                "dim": ["dim", "bashMode", "selectedBg"],
                "terminal": { "foreground": "rgb:ffff/ffff/ffff", "background": "#000000" },
            }),
        );
        assert!(theme.is_dim(Token::Dim));
        assert!(theme.is_dim(Token::BashMode));
        assert!(
            !theme.is_dim(Token::SelectedBg),
            "only foreground tokens are faint"
        );
        assert!(!theme.is_dim(Token::Muted));
        // Faint: the colour mixed 0.4 toward the background, and the dim attribute on top.
        assert_eq!(
            theme.concrete(Token::Dim),
            mix_oklch(Rgb(255, 255, 255), Rgb(0, 0, 0), 0.4)
        );
        assert!(theme.style(Token::Dim).add_modifier.contains(Modifier::DIM));
        assert!(
            !theme
                .style(Token::Muted)
                .add_modifier
                .contains(Modifier::DIM)
        );
        // The attribute applies without colour too.
        let none = theme.with_mode(ColorMode::NoColor);
        assert!(none.style(Token::Dim).add_modifier.contains(Modifier::DIM));
        assert_eq!(none.style(Token::Dim).fg, None);
        assert_eq!(theme.terminal_defaults().0, Rgb(255, 255, 255));
    }

    #[test]
    fn static_gradients_exist_only_where_colours_can_blend() {
        let truecolor = Theme::default();
        assert!(truecolor.selected_gradient().is_some());
        assert!(truecolor.rule_gradient().is_some());
        assert!(truecolor.search_match_gradient().is_some());
        let rich = truecolor.with_mode(ColorMode::Ansi256);
        assert!(rich.selected_gradient().is_some());
        for mode in [ColorMode::Ansi16, ColorMode::NoColor] {
            let flat = truecolor.with_mode(mode);
            assert!(flat.selected_gradient().is_none(), "{mode:?}");
            assert!(flat.rule_gradient().is_none(), "{mode:?}");
            assert!(flat.search_match_gradient().is_none(), "{mode:?}");
        }
        // A palette-indexed accent follows the terminal's palette: no blend.
        let Some(ansi) = Theme::builtin("octocode-ansi", ColorMode::TrueColor) else {
            panic!("the ansi theme loads");
        };
        assert!(ansi.selected_gradient().is_none());
        // A theme that does not paint searchMatchBg has no band.
        assert!(
            all_default_theme(json!({}))
                .search_match_gradient()
                .is_none()
        );
    }

    #[test]
    fn the_selected_row_fades_from_the_accent_toward_the_text() {
        let theme = Theme::default();
        let spans = theme.selected_spans("selected row", Style::default());
        assert_eq!(
            spans[0].style.fg,
            Some(Color::Rgb(0xC0, 0x84, 0xFC)),
            "starts at the accent"
        );
        assert!(spans.len() > 1);
        assert_ne!(spans.last().and_then(|s| s.style.fg), spans[0].style.fg);
        let flat = theme
            .with_mode(ColorMode::Ansi16)
            .selected_spans("x", Style::default());
        assert_eq!(flat.len(), 1);
        assert_eq!(
            flat[0].style,
            theme.with_mode(ColorMode::Ansi16).style(Token::Accent)
        );
    }

    #[test]
    fn a_rule_softens_toward_both_ends_and_a_match_glows_in_the_middle() {
        let theme = Theme::default();
        let rule = theme.rule_spans("─────────────────");
        let first = rule.first().and_then(|s| s.style.fg);
        let last = rule.last().and_then(|s| s.style.fg);
        assert_eq!(first, last);
        let border = theme.fg(Token::Border);
        let middle = rule
            .iter()
            .find(|s| s.style.fg == Some(border))
            .map(|s| s.style.fg);
        assert_eq!(middle, Some(Some(border)));
        let flat = theme.with_mode(ColorMode::NoColor).rule_spans("──");
        assert_eq!(flat.len(), 1);

        // The search band is flat at both ends of a match and glows in its middle (the transcript paints it per cell).
        let Some(band) = theme.search_match_gradient() else {
            panic!("the default theme paints searchMatchBg");
        };
        let bg_at = |cell: usize| band.style_at(cell, 5, Style::default()).bg;
        assert!(matches!(bg_at(0), Some(Color::Rgb(..))));
        assert_eq!(bg_at(0), bg_at(4));
        assert_ne!(bg_at(0), bg_at(2));
    }

    fn draw(spans: Vec<Span<'static>>, width: u16) -> Buffer {
        let area = Rect::new(0, 0, width, 1);
        let mut buffer = Buffer::empty(area);
        Line::from(spans).render(area, &mut buffer);
        buffer
    }

    fn symbols(buffer: &Buffer) -> Vec<String> {
        (0..buffer.area.width)
            .map(|x| buffer[(x, 0)].symbol().to_string())
            .collect()
    }

    #[test]
    fn gradients_render_into_a_buffer_at_several_widths() {
        let theme = Theme::default();
        let text = "日本語 and 🦑 text that is long";
        for width in [1u16, 3, 10, 40] {
            for spans in [
                theme.selected_spans(text, Style::default()),
                theme.rule_spans(text),
            ] {
                // A gradient never moves, drops or adds a cell: the buffer reads as the plain text does.
                let painted = draw(spans, width);
                let plain = draw(vec![Span::raw(text.to_string())], width);
                assert_eq!(symbols(&painted), symbols(&plain), "at {width} cells");
            }
            let selected = draw(theme.selected_spans(text, Style::default()), width);
            if width >= 2 {
                assert_eq!(selected[(0, 0)].fg, Color::Rgb(0xC0, 0x84, 0xFC));
            } else {
                // One cell cannot hold the wide first character: nothing is drawn, as for plain text.
                assert_eq!(selected[(0, 0)].symbol(), " ");
            }
        }
        // Wide: the accent fades along the row, so the last cell is no longer the accent.
        let selected = draw(theme.selected_spans(text, Style::default()), 40);
        let last = crate::text::str_width(text) as u16 - 1;
        assert_eq!(selected[(last, 0)].symbol(), "g");
        assert_ne!(selected[(last, 0)].fg, Color::Rgb(0xC0, 0x84, 0xFC));
    }

    #[test]
    fn the_static_gradients_are_built_once_per_theme() {
        let theme = Theme::default();
        // The cached gradient is the one the TypeScript painter builds from the theme's colours.
        let accent = theme.concrete(Token::Accent);
        assert_eq!(
            theme.selected_gradient(),
            Gradient::new(
                accent,
                mix_oklch(accent, theme.concrete(Token::Text), 0.45),
                ColorMode::TrueColor,
                Layer::Foreground,
                Shape::Linear
            )
            .as_ref()
        );
        // New terminal colours give new gradients: the rule softens toward the reported background.
        let before = theme.rule_spans("────────");
        let after = theme
            .with_terminal_colors(Some(Rgb(0, 0, 0)), Some(Rgb(0x30, 0x10, 0x10)))
            .rule_spans("────────");
        assert_ne!(before[0].style.fg, after[0].style.fg);
    }

    #[test]
    fn brand_spinner_styles_are_cached_for_both_frame_sets() {
        let theme = Theme::default();
        let ramp = BrandRamp::from_theme(&theme);
        for count in [glyphs::SPINNER.len(), glyphs::SPINNER_ASCII.len(), 3, 1] {
            for index in 0..count * 2 {
                assert_eq!(
                    theme.brand_spinner_style(index, count),
                    ramp.frame_style(index, count),
                    "{index} of {count}"
                );
            }
        }
        // No frames at all never panics.
        assert_eq!(theme.brand_spinner_style(3, 0), ramp.frame_style(0, 0));
        // The cache follows the colour mode.
        let basic = theme.with_mode(ColorMode::Ansi16);
        assert!(!matches!(
            basic.brand_spinner_style(5, 10).fg,
            Some(Color::Rgb(..))
        ));
    }

    #[test]
    fn a_theme_from_the_host_takes_its_name_and_appearance() {
        let names: Vec<String> = Token::ALL
            .iter()
            .map(|token| token.name().to_string())
            .collect();
        let host = crate::protocol::HostTheme {
            name: "system".to_string(),
            appearance: Some("light".to_string()),
            colors: names
                .iter()
                .map(|name| (name.clone(), "#000000".to_string()))
                .collect(),
            defaults: names,
            ..Default::default()
        };
        let Ok(theme) = Theme::from_host(&host, ColorMode::TrueColor) else {
            panic!("the host theme loads");
        };
        assert_eq!(theme.name, "system");
        assert_eq!(theme.appearance, Appearance::Light);
        // A light theme guesses a white terminal.
        assert_eq!(
            theme.terminal_defaults(),
            (Rgb(0, 0, 0), Rgb(255, 255, 255))
        );
        let slash = crate::protocol::HostTheme {
            name: "a/b".to_string(),
            ..host
        };
        assert_eq!(
            Theme::from_host(&slash, ColorMode::TrueColor).err(),
            Some(ThemeError::InvalidName("a/b".to_string()))
        );
    }

    #[test]
    fn palette_tokens_from_the_host_are_drawn_as_palette_indices_and_never_blend() {
        let host = crate::protocol::HostTheme {
            name: "ansi".to_string(),
            colors: Token::ALL
                .iter()
                .map(|token| (token.name().to_string(), "#112233".to_string()))
                .collect(),
            indexed: [("accent".to_string(), 13_u8), ("border".to_string(), 8_u8)]
                .into_iter()
                .collect(),
            ..Default::default()
        };
        let Ok(theme) = Theme::from_host(&host, ColorMode::TrueColor) else {
            panic!("the host theme loads");
        };
        // The index wins over the hex fallback; a token without one keeps its hex.
        assert_eq!(theme.fg(Token::Accent), Color::Indexed(13));
        assert_eq!(theme.fg(Token::Border), Color::Indexed(8));
        assert_eq!(theme.fg(Token::Text), Color::Rgb(0x11, 0x22, 0x33));
        // A palette colour follows the terminal's palette, which a fixed mix would override.
        assert!(theme.selected_gradient().is_none());
        assert!(theme.rule_gradient().is_none());
        // 256 colours keep the index; 16 colours map it.
        let basic = Theme::from_host(&host, ColorMode::Ansi16).unwrap_or_default_for_test();
        assert_eq!(basic.fg(Token::Accent), Color::LightMagenta);
    }

    #[test]
    fn a_theme_without_an_appearance_follows_the_terminal_report() {
        // No background reported: the light/dark report decides, then dark.
        let theme = all_default_theme(json!({ "terminal": { "appearance": "light" } }));
        assert_eq!(theme.appearance, Appearance::Light);
        assert_eq!(theme.terminal_defaults().1, Rgb(255, 255, 255));
        let reported = all_default_theme(json!({})).with_terminal_scheme(Some(Appearance::Light));
        assert_eq!(reported.appearance, Appearance::Light);
        assert_eq!(reported.concrete(Token::Text), Rgb(0, 0, 0));
        // A reported background beats the report.
        let measured = reported.with_terminal_colors(None, Some(Rgb(5, 5, 5)));
        assert_eq!(measured.appearance, Appearance::Dark);
        assert_eq!(measured.terminal().scheme, Some(Appearance::Light));
        // A theme with its own appearance ignores both.
        assert_eq!(
            Theme::default()
                .with_terminal_scheme(Some(Appearance::Light))
                .appearance,
            Appearance::Dark
        );
    }

    #[test]
    fn tool_bands_and_surface_fills_are_off_by_default() {
        let theme = Theme::default();
        // octocode-dark leaves the tool bands at the terminal default, so they do not paint.
        assert!(!theme.paints_background(Token::ToolPendingBg));
        assert!(theme.paints_background(Token::UserMessageBg));
        for band in [ToolBand::Pending, ToolBand::Success, ToolBand::Error] {
            assert_eq!(theme.tool_band(band, false), Style::default());
        }
        assert_eq!(
            theme.surface_fill(SurfaceFill::User, false),
            theme.style(Token::UserMessageBg)
        );
    }

    #[test]
    fn enabled_bands_blend_the_state_colour_into_the_terminal_background() {
        let theme = Theme::default();
        let (_, background) = theme.terminal_defaults();
        let success = theme.tool_band(ToolBand::Success, true);
        let expected = mix_srgb(background, theme.concrete(Token::Success), 0.06);
        assert_eq!(
            success.bg,
            Some(Color::Rgb(expected.0, expected.1, expected.2))
        );
        let error = theme.tool_band(ToolBand::Error, true);
        assert_ne!(error.bg, success.bg);
        let fill = theme.surface_fill(SurfaceFill::Custom, true);
        let tint = mix_srgb(background, theme.concrete(Token::Accent), 0.08);
        assert_eq!(fill.bg, Some(Color::Rgb(tint.0, tint.1, tint.2)));
        // Without colour a band never paints, enabled or not.
        let none = theme.with_mode(ColorMode::NoColor);
        assert_eq!(none.tool_band(ToolBand::Success, true), Style::default());
        assert_eq!(none.surface_fill(SurfaceFill::User, true), Style::default());
        // A light theme blends a little more.
        let Some(light) = Theme::builtin("octocode-light", ColorMode::TrueColor) else {
            panic!("the light theme loads");
        };
        let light_band = light.tool_band(ToolBand::Success, true);
        let (_, light_bg) = light.terminal_defaults();
        let wanted = mix_srgb(light_bg, light.concrete(Token::Success), 0.08);
        // octocode-light leaves its tool bands at the terminal default, so the blend applies.
        assert!(!light.paints_background(Token::ToolSuccessBg));
        assert_eq!(
            light_band.bg,
            Some(Color::Rgb(wanted.0, wanted.1, wanted.2))
        );
        // A theme that paints its own band keeps it with bands on.
        let painted = all_default_theme_with(&[("toolSuccessBg", "#102010")], json!({}));
        assert_eq!(
            painted.tool_band(ToolBand::Success, true),
            painted.style(Token::ToolSuccessBg)
        );
        assert_eq!(
            painted.tool_band(ToolBand::Success, true).bg,
            Some(Color::Rgb(0x10, 0x20, 0x10))
        );
    }

    #[test]
    fn every_builtin_theme_declares_appearance_and_distinct_search_and_user_bgs() {
        for (name, raw) in BUILTIN_THEMES {
            let parsed: serde_json::Value =
                serde_json::from_str(raw).unwrap_or_else(|e| panic!("{name}: {e}"));
            assert!(
                matches!(
                    parsed.get("appearance").and_then(|v| v.as_str()),
                    Some("dark" | "light")
                ),
                "{name} must declare explicit appearance"
            );
            let colors = parsed
                .get("colors")
                .and_then(|v| v.as_object())
                .unwrap_or_else(|| panic!("{name} missing colors"));
            for required in [
                "scrollbarTrack",
                "scrollbarThumb",
                "searchMatchBg",
                "searchMatchText",
            ] {
                assert!(
                    colors.contains_key(required),
                    "{name} missing explicit {required}"
                );
            }
            let theme = Theme::builtin(name, ColorMode::TrueColor)
                .unwrap_or_else(|| panic!("{name} failed to load"));
            assert_ne!(
                theme.bg(Token::SearchMatchBg),
                theme.bg(Token::SelectedBg),
                "{name}: searchMatchBg must differ from selectedBg"
            );
            if name != "octocode-ansi" {
                assert_ne!(
                    theme.bg(Token::UserMessageBg),
                    theme.bg(Token::SelectedBg),
                    "{name}: userMessageBg must differ from selectedBg"
                );
            }
        }
    }

    #[test]
    fn orbit_and_shimmer_luts_are_prebaked_and_ansi_emits_no_rgb() {
        let dark = Theme::octocode_dark(ColorMode::TrueColor);
        let ramp = BrandRamp::from_theme(&dark);
        assert!(ramp.blends());
        assert_eq!(dark.brand_spinner_orbit.len(), glyphs::ORBIT.len());
        for frame in 0..glyphs::ORBIT.len() {
            assert_eq!(
                dark.brand_spinner_style(frame, glyphs::ORBIT.len()),
                ramp.frame_style(frame, glyphs::ORBIT.len())
            );
        }
        assert!(dark.shimmer_colors().is_some());

        let ansi = Theme::builtin("octocode-ansi", ColorMode::TrueColor).unwrap();
        assert!(!BrandRamp::from_theme(&ansi).blends());
        assert!(ansi.shimmer_colors().is_none());
        for frame in 0..glyphs::ORBIT.len() {
            let style = ansi.brand_spinner_style(frame, glyphs::ORBIT.len());
            assert!(
                !matches!(style.fg, Some(Color::Rgb(..))),
                "octocode-ansi Orbit frame {frame} emitted Color::Rgb: {:?}",
                style.fg
            );
        }
    }

    #[test]
    fn prompt_border_token_reflects_thinking_level() {
        use crate::protocol::ThinkingLevel;
        assert_eq!(Theme::prompt_border_token(None), Token::Accent);
        assert_eq!(
            Theme::prompt_border_token(Some(&ThinkingLevel::Off)),
            Token::ThinkingOff
        );
        assert_eq!(
            Theme::prompt_border_token(Some(&ThinkingLevel::Minimal)),
            Token::ThinkingMinimal
        );
        assert_eq!(
            Theme::prompt_border_token(Some(&ThinkingLevel::Low)),
            Token::ThinkingLow
        );
        assert_eq!(
            Theme::prompt_border_token(Some(&ThinkingLevel::Medium)),
            Token::ThinkingMedium
        );
        assert_eq!(
            Theme::prompt_border_token(Some(&ThinkingLevel::High)),
            Token::ThinkingHigh
        );
        assert_eq!(
            Theme::prompt_border_token(Some(&ThinkingLevel::Xhigh)),
            Token::ThinkingXhigh
        );
        assert_eq!(
            Theme::prompt_border_token(Some(&ThinkingLevel::Max)),
            Token::ThinkingMax
        );
    }
}
