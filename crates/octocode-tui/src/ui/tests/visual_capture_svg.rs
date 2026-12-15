//! Deterministic TrueColor SVG screenshot renderer from `ratatui::buffer::Buffer`, with custom pixel-aligned geometry
//! for Box Drawing (`U+2500..=U+257F`) and Block Elements (`U+2580..=U+259F`) matching modern GPU terminals.

use std::fmt::Write as _;

use ratatui::buffer::Buffer;
use ratatui::style::{Color, Modifier};

use crate::theme::oklab::{Rgb, indexed_to_rgb};
use crate::theme::{Appearance, Theme};

const CELL_W: f32 = 8.4;
const CELL_H: f32 = 17.0;
const PAD_X: f32 = 14.0;
const PAD_Y: f32 = 12.0;
const HEADER_H: f32 = 30.0;

fn default_canvas(theme: &Theme) -> (Rgb, Rgb) {
    match theme.appearance {
        Appearance::Dark => (Rgb(0xE6, 0xED, 0xF3), Rgb(0x0D, 0x11, 0x17)),
        Appearance::Light => (Rgb(0x24, 0x29, 0x2F), Rgb(0xFF, 0xFF, 0xFF)),
    }
}

pub(super) fn resolve_cell_colors(
    fg: Color,
    bg: Color,
    reversed: bool,
    theme: &Theme,
) -> (Rgb, Rgb) {
    let (def_fg, def_bg) = default_canvas(theme);
    let map_fg = |c: Color| match c {
        Color::Reset => def_fg,
        Color::Rgb(r, g, b) => Rgb(r, g, b),
        Color::Indexed(i) => indexed_to_rgb(i),
        _ => def_fg,
    };
    let map_bg = |c: Color| match c {
        Color::Reset => def_bg,
        Color::Rgb(r, g, b) => Rgb(r, g, b),
        Color::Indexed(i) => indexed_to_rgb(i),
        _ => def_bg,
    };
    let (resolved_fg, resolved_bg) = (map_fg(fg), map_bg(bg));
    if reversed {
        (resolved_bg, resolved_fg)
    } else {
        (resolved_fg, resolved_bg)
    }
}

/// Strips OSC-8 hyperlink wrappers (`\x1b]8;...;url\x1b\\g\x1b]8;;\x1b\\`) that `rich::link` embeds inside a cell
/// symbol, returning only the visible grapheme.
pub(super) fn visible_symbol(raw: &str) -> String {
    if !raw.contains('\u{1b}') {
        return raw.to_string();
    }
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\u{1b}' && chars.peek() == Some(&']') {
            chars.next();
            while let Some(c) = chars.next() {
                if c == '\u{07}' {
                    break;
                }
                if c == '\u{1b}' && chars.peek() == Some(&'\\') {
                    chars.next();
                    break;
                }
            }
        } else {
            out.push(ch);
        }
    }
    out
}

fn xml_escape(text: &str, out: &mut String) {
    for ch in text.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            _ => out.push(ch),
        }
    }
}

/// Custom GPU-terminal-style vector primitives for seamless rules, rounded corners, tree guides, and block art.
fn draw_custom_glyph(sym: &str, x: f32, y: f32, hex: &str, opacity: f32, out: &mut String) -> bool {
    let mut chars = sym.chars();
    let (Some(ch), None) = (chars.next(), chars.next()) else {
        return false;
    };
    let cx = x + CELL_W * 0.5;
    let cy = y + CELL_H * 0.5;
    let x2 = x + CELL_W;
    let y2 = y + CELL_H;
    let op = if opacity < 0.99 {
        format!(" opacity=\"{opacity:.2}\"")
    } else {
        String::new()
    };
    let sw = 1.35_f32;
    let r = (CELL_W * 0.45).min(3.8);
    match ch {
        // Block elements (`▄██▄` wordmark, user bar `▎`, scrollbars `┃` / `█`)
        '█' => {
            let _ = writeln!(
                out,
                "<rect x=\"{x:.2}\" y=\"{y:.2}\" width=\"{w:.2}\" height=\"{h:.2}\" fill=\"{hex}\"{op}/>",
                w = CELL_W + 0.25,
                h = CELL_H + 0.25
            );
        }
        '▀' => {
            let _ = writeln!(
                out,
                "<rect x=\"{x:.2}\" y=\"{y:.2}\" width=\"{w:.2}\" height=\"{h:.2}\" fill=\"{hex}\"{op}/>",
                w = CELL_W + 0.25,
                h = CELL_H * 0.5 + 0.2
            );
        }
        '▄' => {
            let _ = writeln!(
                out,
                "<rect x=\"{x:.2}\" y=\"{cy:.2}\" width=\"{w:.2}\" height=\"{h:.2}\" fill=\"{hex}\"{op}/>",
                w = CELL_W + 0.25,
                h = CELL_H * 0.5 + 0.25
            );
        }
        '▌' => {
            let _ = writeln!(
                out,
                "<rect x=\"{x:.2}\" y=\"{y:.2}\" width=\"{w:.2}\" height=\"{h:.2}\" fill=\"{hex}\"{op}/>",
                w = CELL_W * 0.5 + 0.2,
                h = CELL_H + 0.25
            );
        }
        '▐' => {
            let _ = writeln!(
                out,
                "<rect x=\"{cx:.2}\" y=\"{y:.2}\" width=\"{w:.2}\" height=\"{h:.2}\" fill=\"{hex}\"{op}/>",
                w = CELL_W * 0.5 + 0.25,
                h = CELL_H + 0.25
            );
        }
        '▎' => {
            let _ = writeln!(
                out,
                "<rect x=\"{x:.2}\" y=\"{y:.2}\" width=\"{w:.2}\" height=\"{h:.2}\" fill=\"{hex}\"{op}/>",
                w = (CELL_W * 0.30).max(2.4),
                h = CELL_H + 0.25
            );
        }
        // Box drawing
        '─' => {
            let _ = writeln!(
                out,
                "<line x1=\"{x:.2}\" y1=\"{cy:.2}\" x2=\"{x2:.2}\" y2=\"{cy:.2}\" stroke=\"{hex}\" stroke-width=\"{sw}\"{op}/>"
            );
        }
        '│' => {
            let _ = writeln!(
                out,
                "<line x1=\"{cx:.2}\" y1=\"{y:.2}\" x2=\"{cx:.2}\" y2=\"{y2:.2}\" stroke=\"{hex}\" stroke-width=\"{sw}\"{op}/>"
            );
        }
        '┃' => {
            let _ = writeln!(
                out,
                "<line x1=\"{cx:.2}\" y1=\"{y:.2}\" x2=\"{cx:.2}\" y2=\"{y2:.2}\" stroke=\"{hex}\" stroke-width=\"2.6\"{op}/>"
            );
        }
        '╭' => {
            let _ = writeln!(
                out,
                "<path d=\"M {x2:.2} {cy:.2} H {rx:.2} A {r:.2} {r:.2} 0 0 0 {cx:.2} {ry:.2} V {y2:.2}\" fill=\"none\" stroke=\"{hex}\" stroke-width=\"{sw}\"{op}/>",
                rx = cx + r,
                ry = cy + r
            );
        }
        '╮' => {
            let _ = writeln!(
                out,
                "<path d=\"M {x:.2} {cy:.2} H {rx:.2} A {r:.2} {r:.2} 0 0 1 {cx:.2} {ry:.2} V {y2:.2}\" fill=\"none\" stroke=\"{hex}\" stroke-width=\"{sw}\"{op}/>",
                rx = cx - r,
                ry = cy + r
            );
        }
        '╰' => {
            let _ = writeln!(
                out,
                "<path d=\"M {cx:.2} {y:.2} V {ry:.2} A {r:.2} {r:.2} 0 0 0 {rx:.2} {cy:.2} H {x2:.2}\" fill=\"none\" stroke=\"{hex}\" stroke-width=\"{sw}\"{op}/>",
                rx = cx + r,
                ry = cy - r
            );
        }
        '╯' => {
            let _ = writeln!(
                out,
                "<path d=\"M {cx:.2} {y:.2} V {ry:.2} A {r:.2} {r:.2} 0 0 1 {rx:.2} {cy:.2} H {x:.2}\" fill=\"none\" stroke=\"{hex}\" stroke-width=\"{sw}\"{op}/>",
                rx = cx - r,
                ry = cy - r
            );
        }
        '┌' => {
            let _ = writeln!(
                out,
                "<path d=\"M {x2:.2} {cy:.2} H {cx:.2} V {y2:.2}\" fill=\"none\" stroke=\"{hex}\" stroke-width=\"{sw}\"{op}/>"
            );
        }
        '┐' => {
            let _ = writeln!(
                out,
                "<path d=\"M {x:.2} {cy:.2} H {cx:.2} V {y2:.2}\" fill=\"none\" stroke=\"{hex}\" stroke-width=\"{sw}\"{op}/>"
            );
        }
        '└' => {
            let _ = writeln!(
                out,
                "<path d=\"M {cx:.2} {y:.2} V {cy:.2} H {x2:.2}\" fill=\"none\" stroke=\"{hex}\" stroke-width=\"{sw}\"{op}/>"
            );
        }
        '┘' => {
            let _ = writeln!(
                out,
                "<path d=\"M {cx:.2} {y:.2} V {cy:.2} H {x:.2}\" fill=\"none\" stroke=\"{hex}\" stroke-width=\"{sw}\"{op}/>"
            );
        }
        '├' => {
            let _ = writeln!(
                out,
                "<path d=\"M {cx:.2} {y:.2} V {y2:.2} M {cx:.2} {cy:.2} H {x2:.2}\" fill=\"none\" stroke=\"{hex}\" stroke-width=\"{sw}\"{op}/>"
            );
        }
        '┤' => {
            let _ = writeln!(
                out,
                "<path d=\"M {cx:.2} {y:.2} V {y2:.2} M {x:.2} {cy:.2} H {cx:.2}\" fill=\"none\" stroke=\"{hex}\" stroke-width=\"{sw}\"{op}/>"
            );
        }
        '┬' => {
            let _ = writeln!(
                out,
                "<path d=\"M {x:.2} {cy:.2} H {x2:.2} M {cx:.2} {cy:.2} V {y2:.2}\" fill=\"none\" stroke=\"{hex}\" stroke-width=\"{sw}\"{op}/>"
            );
        }
        '┴' => {
            let _ = writeln!(
                out,
                "<path d=\"M {x:.2} {cy:.2} H {x2:.2} M {cx:.2} {y:.2} V {cy:.2}\" fill=\"none\" stroke=\"{hex}\" stroke-width=\"{sw}\"{op}/>"
            );
        }
        '┼' => {
            let _ = writeln!(
                out,
                "<path d=\"M {x:.2} {cy:.2} H {x2:.2} M {cx:.2} {y:.2} V {y2:.2}\" fill=\"none\" stroke=\"{hex}\" stroke-width=\"{sw}\"{op}/>"
            );
        }
        '⎿' => {
            let gy = y + CELL_H * 0.62;
            let _ = writeln!(
                out,
                "<path d=\"M {cx:.2} {y:.2} V {gy:.2} H {x2:.2}\" fill=\"none\" stroke=\"{hex}\" stroke-width=\"{sw}\"{op}/>",
                y = y + 2.0
            );
        }
        _ => return false,
    }
    true
}

pub(super) fn buffer_to_svg(buffer: &Buffer, theme: &Theme, name: &str) -> String {
    let cols = f32::from(buffer.area.width);
    let rows = f32::from(buffer.area.height);
    let total_w = (PAD_X * 2.0 + cols * CELL_W).ceil();
    let total_h = (HEADER_H + PAD_Y * 2.0 + rows * CELL_H).ceil();
    let (def_fg, def_bg) = default_canvas(theme);
    let bg_hex = def_bg.to_hex();
    let fg_hex = def_fg.to_hex();
    let chrome_bg = match theme.appearance {
        Appearance::Dark => "#161B22",
        Appearance::Light => "#F3F4F6",
    };
    let chrome_border = match theme.appearance {
        Appearance::Dark => "#30363D",
        Appearance::Light => "#D0D7DE",
    };
    let title_fg = match theme.appearance {
        Appearance::Dark => "#8B949E",
        Appearance::Light => "#57606A",
    };

    let mut out = String::with_capacity(
        usize::from(buffer.area.width) * usize::from(buffer.area.height) * 24,
    );
    let _ = writeln!(
        out,
        "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{total_w}\" height=\"{total_h}\" viewBox=\"0 0 {total_w} {total_h}\">"
    );
    let _ = writeln!(
        out,
        "<style>text {{ font-family: 'SF Mono', 'JetBrains Mono', 'Menlo', ui-monospace, monospace; font-size: 13.4px; dominant-baseline: alphabetic; }}</style>"
    );
    let _ = writeln!(
        out,
        "<rect x=\"0.5\" y=\"0.5\" width=\"{w}\" height=\"{h}\" rx=\"10\" fill=\"{bg_hex}\" stroke=\"{chrome_border}\" stroke-width=\"1\"/>",
        w = total_w - 1.0,
        h = total_h - 1.0
    );
    let _ = writeln!(
        out,
        "<path d=\"M 1 10.5 A 9.5 9.5 0 0 1 10.5 1 H {r:.1} A 9.5 9.5 0 0 1 {w:.1} 10.5 V {HEADER_H:.1} H 1 Z\" fill=\"{chrome_bg}\"/>",
        r = total_w - 10.5,
        w = total_w - 1.0
    );
    let _ = writeln!(
        out,
        "<line x1=\"1\" y1=\"{HEADER_H}\" x2=\"{w}\" y2=\"{HEADER_H}\" stroke=\"{chrome_border}\" stroke-width=\"1\"/>",
        w = total_w - 1.0
    );
    for (dx, color) in [(16.0, "#FF5F56"), (34.0, "#FFBD2E"), (52.0, "#27C93F")] {
        let _ = writeln!(
            out,
            "<circle cx=\"{dx}\" cy=\"15\" r=\"5.2\" fill=\"{color}\"/>"
        );
    }
    let mut header_label = String::new();
    xml_escape(
        &format!(
            "{name} · {}×{} · {}",
            buffer.area.width, buffer.area.height, theme.name
        ),
        &mut header_label,
    );
    let _ = writeln!(
        out,
        "<text x=\"{cx:.1}\" y=\"19.5\" fill=\"{title_fg}\" text-anchor=\"middle\" font-size=\"11.5\">{header_label}</text>",
        cx = total_w * 0.5
    );

    // Layer 1: coalesced non-default background fills per row.
    for row in 0..buffer.area.height {
        let y = HEADER_H + PAD_Y + f32::from(row) * CELL_H;
        let mut col = 0u16;
        while col < buffer.area.width {
            let cell = &buffer[(col, row)];
            let (_, cell_bg) = resolve_cell_colors(
                cell.fg,
                cell.bg,
                cell.modifier.contains(Modifier::REVERSED),
                theme,
            );
            if cell_bg == def_bg {
                col += 1;
                continue;
            }
            let start = col;
            col += 1;
            while col < buffer.area.width {
                let next = &buffer[(col, row)];
                let (_, next_bg) = resolve_cell_colors(
                    next.fg,
                    next.bg,
                    next.modifier.contains(Modifier::REVERSED),
                    theme,
                );
                if next_bg != cell_bg {
                    break;
                }
                col += 1;
            }
            let x = PAD_X + f32::from(start) * CELL_W;
            let w = f32::from(col - start) * CELL_W;
            let _ = writeln!(
                out,
                "<rect x=\"{x:.2}\" y=\"{y:.2}\" width=\"{w:.2}\" height=\"{h:.2}\" fill=\"{hex}\"/>",
                h = CELL_H + 0.25,
                hex = cell_bg.to_hex()
            );
        }
    }

    // Layer 2: custom vector glyphs + positioned text cells (exact column grid, zero drift).
    for row in 0..buffer.area.height {
        let y = HEADER_H + PAD_Y + f32::from(row) * CELL_H;
        let baseline = y + 13.1;
        let mut skip_next = false;
        for col in 0..buffer.area.width {
            if skip_next {
                skip_next = false;
                continue;
            }
            let cell = &buffer[(col, row)];
            let clean = visible_symbol(cell.symbol());
            let sym = clean.as_str();
            if sym.is_empty() || sym == " " {
                continue;
            }
            if crate::text::str_width(sym) > 1 {
                skip_next = true;
            }
            let x = PAD_X + f32::from(col) * CELL_W;
            let (cell_fg, _) = resolve_cell_colors(
                cell.fg,
                cell.bg,
                cell.modifier.contains(Modifier::REVERSED),
                theme,
            );
            let hex = cell_fg.to_hex();
            let opacity = if cell.modifier.contains(Modifier::DIM) {
                0.68
            } else {
                1.0
            };
            if draw_custom_glyph(sym, x, y, &hex, opacity, &mut out) {
                continue;
            }
            let mut attrs = String::new();
            if hex != fg_hex {
                let _ = write!(attrs, " fill=\"{hex}\"");
            } else {
                let _ = write!(attrs, " fill=\"{fg_hex}\"");
            }
            if opacity < 0.99 {
                let _ = write!(attrs, " opacity=\"{opacity:.2}\"");
            }
            if cell.modifier.contains(Modifier::BOLD) {
                attrs.push_str(" font-weight=\"700\"");
            }
            if cell.modifier.contains(Modifier::ITALIC) {
                attrs.push_str(" font-style=\"italic\"");
            }
            if cell.modifier.contains(Modifier::UNDERLINED) {
                attrs.push_str(" text-decoration=\"underline\"");
            }
            let mut escaped = String::new();
            xml_escape(sym, &mut escaped);
            let _ = writeln!(
                out,
                "<text x=\"{x:.2}\" y=\"{baseline:.2}\"{attrs}>{escaped}</text>"
            );
        }
    }

    out.push_str("</svg>\n");
    out
}
