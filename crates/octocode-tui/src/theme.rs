use ratatui::style::Color;
use serde::Deserialize;
use std::collections::HashMap;
use std::path::Path;

#[derive(Debug, Clone)]
pub struct Theme {
    pub name: String,
    pub accent: Color,
    pub border: Color,
    pub border_accent: Color,
    pub border_muted: Color,
    pub success: Color,
    pub error: Color,
    pub warning: Color,
    pub muted: Color,
    pub dim: Color,
    pub text: Color,
    pub thinking_text: Color,
    pub user_message_bg: Color,
    pub tool_title: Color,
    pub tool_reason: Color,
}

impl Default for Theme {
    fn default() -> Self {
        Self {
            name: "octocode-dark".to_string(),
            accent: Color::Rgb(0xC0, 0x84, 0xFC),
            border: Color::Rgb(0x8B, 0x94, 0x9E),
            border_accent: Color::Rgb(0xA7, 0x8B, 0xFA),
            border_muted: Color::Rgb(0x6E, 0x76, 0x81),
            success: Color::Rgb(0x56, 0xD3, 0x64),
            error: Color::Rgb(0xFF, 0x6B, 0x6B),
            warning: Color::Rgb(0xF2, 0xC1, 0x4E),
            muted: Color::Rgb(0xA7, 0xB0, 0xBC),
            dim: Color::Rgb(0x8B, 0x94, 0x9E),
            text: Color::Reset,
            thinking_text: Color::Rgb(0xA7, 0xB0, 0xBC),
            user_message_bg: Color::Rgb(0x16, 0x1B, 0x22),
            tool_title: Color::Rgb(0xC0, 0x84, 0xFC),
            tool_reason: Color::Rgb(0x5E, 0xEA, 0xD4),
        }
    }
}

#[derive(Deserialize)]
struct ThemeFile {
    name: Option<String>,
    #[serde(default)]
    vars: HashMap<String, String>,
    #[serde(default)]
    colors: HashMap<String, String>,
}

impl Theme {
    pub fn load_from_file(path: &Path) -> Self {
        let Ok(raw) = std::fs::read_to_string(path) else {
            return Self::default();
        };
        let Ok(file) = serde_json::from_str::<ThemeFile>(&raw) else {
            return Self::default();
        };

        let mut theme = Self::default();
        if let Some(name) = file.name {
            theme.name = name;
        }

        let resolve = |key: &str, fallback: Color| -> Color {
            let Some(val) = file.colors.get(key) else {
                return fallback;
            };
            if val.is_empty() {
                return Color::Reset;
            }
            let hex = file.vars.get(val).map(String::as_str).unwrap_or(val);
            parse_hex_color(hex).unwrap_or(fallback)
        };

        theme.accent = resolve("accent", theme.accent);
        theme.border = resolve("border", theme.border);
        theme.border_accent = resolve("borderAccent", theme.border_accent);
        theme.border_muted = resolve("borderMuted", theme.border_muted);
        theme.success = resolve("success", theme.success);
        theme.error = resolve("error", theme.error);
        theme.warning = resolve("warning", theme.warning);
        theme.muted = resolve("muted", theme.muted);
        theme.dim = resolve("dim", theme.dim);
        theme.text = resolve("text", theme.text);
        theme.thinking_text = resolve("thinkingText", theme.thinking_text);
        theme.user_message_bg = resolve("userMessageBg", theme.user_message_bg);
        theme.tool_title = resolve("toolTitle", theme.tool_title);
        theme.tool_reason = resolve("toolReason", theme.tool_reason);
        theme
    }
}

fn parse_hex_color(s: &str) -> Option<Color> {
    let hex = s.strip_prefix('#')?;
    if hex.len() != 6 {
        return None;
    }
    let r = u8::from_str_radix(&hex[0..2], 16).ok()?;
    let g = u8::from_str_radix(&hex[2..4], 16).ok()?;
    let b = u8::from_str_radix(&hex[4..6], 16).ok()?;
    Some(Color::Rgb(r, g, b))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_hex_colors() {
        assert_eq!(
            parse_hex_color("#C084FC"),
            Some(Color::Rgb(0xC0, 0x84, 0xFC))
        );
        assert_eq!(parse_hex_color("invalid"), None);
    }
}
