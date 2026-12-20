//! SGR-styled terminal text (what a feature component renders) as styled spans. Only styling survives: colours,
//! bold, dim, italic, underline, reverse and strike-through. Every other escape sequence and control character is
//! dropped, so text from a feature cannot move the cursor or write to the terminal.

use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};

use crate::theme::ColorMode;
use crate::theme::color_mode::degrade;

use super::width::OUTPUT_TAB_STOP as TAB_STOP;

/// One row of SGR text as a styled line, keeping full truecolor.
#[cfg(test)]
pub fn parse_line(text: &str) -> Line<'static> {
    parse_line_in(text, ColorMode::TrueColor)
}

/// One row of SGR text as a styled line, degrading SGR colours to `mode` (and dropping colour under `NoColor`)
/// while expanding tabs to the next 4-column tab stop.
pub fn parse_line_in(text: &str, mode: ColorMode) -> Line<'static> {
    let mut style = Style::default();
    parse_line_with_style(text, &mut style, mode)
}

/// Multi-line SGR text parsed line by line, carrying active SGR style across newlines and degrading colours to `mode`.
pub fn parse_lines_in(text: &str, mode: ColorMode) -> Vec<Line<'static>> {
    let mut style = Style::default();
    text.split('\n')
        .map(|line| parse_line_with_style(line, &mut style, mode))
        .collect()
}

fn parse_line_with_style(text: &str, style: &mut Style, mode: ColorMode) -> Line<'static> {
    let mut spans: Vec<Span<'static>> = Vec::new();
    let mut run = String::new();
    let mut col: usize = 0;
    let mut chars = text.chars().peekable();
    let flush =
        |run: &mut String, style: Style, spans: &mut Vec<Span<'static>>, col: &mut usize| {
            if !run.is_empty() {
                let expanded = super::expand_tabs_from(run, TAB_STOP, col).into_owned();
                run.clear();
                spans.push(Span::styled(expanded, style));
            }
        };
    while let Some(ch) = chars.next() {
        match ch {
            '\x1b' => match chars.peek().copied() {
                Some('[') => {
                    chars.next();
                    let mut params = String::new();
                    let mut last = None;
                    for next in chars.by_ref() {
                        if ('\u{40}'..='\u{7e}').contains(&next) {
                            last = Some(next);
                            break;
                        }
                        params.push(next);
                    }
                    if last == Some('m') {
                        flush(&mut run, *style, &mut spans, &mut col);
                        *style = apply_sgr(*style, &params, mode);
                    }
                }
                Some(']') => {
                    // OSC: up to BEL or ST.
                    chars.next();
                    while let Some(next) = chars.next() {
                        if next == '\x07' {
                            break;
                        }
                        if next == '\x1b' {
                            chars.next();
                            break;
                        }
                    }
                }
                Some(_) => {
                    chars.next();
                }
                None => {}
            },
            '\t' => {
                run.push('\t');
            }
            ch if ch.is_control() => {}
            ch => {
                run.push(ch);
            }
        }
    }
    flush(&mut run, *style, &mut spans, &mut col);
    Line::from(spans)
}

fn set_fg(style: Style, color: Color, mode: ColorMode) -> Style {
    if mode == ColorMode::NoColor {
        style
    } else {
        style.fg(degrade(color, mode))
    }
}

fn set_bg(style: Style, color: Color, mode: ColorMode) -> Style {
    if mode == ColorMode::NoColor {
        style
    } else {
        style.bg(degrade(color, mode))
    }
}

fn ansi16_color(index: u16) -> Color {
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

fn apply_sgr(mut style: Style, params: &str, mode: ColorMode) -> Style {
    let codes: Vec<u16> = if params.is_empty() {
        vec![0]
    } else {
        params
            .split([';', ':'])
            .map(|part| part.parse().unwrap_or(0))
            .collect()
    };
    let mut at = 0;
    while at < codes.len() {
        let code = codes[at];
        at += 1;
        match code {
            0 => style = Style::default(),
            1 => style = style.add_modifier(Modifier::BOLD),
            2 => style = style.add_modifier(Modifier::DIM),
            3 => style = style.add_modifier(Modifier::ITALIC),
            4 => style = style.add_modifier(Modifier::UNDERLINED),
            7 => style = style.add_modifier(Modifier::REVERSED),
            9 => style = style.add_modifier(Modifier::CROSSED_OUT),
            22 => style = style.remove_modifier(Modifier::BOLD | Modifier::DIM),
            23 => style = style.remove_modifier(Modifier::ITALIC),
            24 => style = style.remove_modifier(Modifier::UNDERLINED),
            27 => style = style.remove_modifier(Modifier::REVERSED),
            29 => style = style.remove_modifier(Modifier::CROSSED_OUT),
            30..=37 => {
                style = set_fg(style, ansi16_color(code - 30), mode);
            }
            90..=97 => {
                style = set_fg(style, ansi16_color(code - 90 + 8), mode);
            }
            40..=47 => {
                style = set_bg(style, ansi16_color(code - 40), mode);
            }
            100..=107 => {
                style = set_bg(style, ansi16_color(code - 100 + 8), mode);
            }
            39 => style.fg = None,
            49 => style.bg = None,
            38 | 48 => {
                let (color, used) = extended(&codes[at..]);
                at += used;
                if let Some(color) = color {
                    style = if code == 38 {
                        set_fg(style, color, mode)
                    } else {
                        set_bg(style, color, mode)
                    };
                }
            }
            _ => {}
        }
    }
    style
}

/// `5;n` or `2;r;g;b` after a 38 or 48: the colour and how many parameters it took.
fn extended(rest: &[u16]) -> (Option<Color>, usize) {
    let byte = |value: u16| u8::try_from(value).unwrap_or(u8::MAX);
    match rest {
        [5, n, ..] => (Some(Color::Indexed(byte(*n))), 2),
        [2, r, g, b, ..] => (Some(Color::Rgb(byte(*r), byte(*g), byte(*b))), 4),
        [5] | [2, ..] => (None, rest.len()),
        _ => (None, 0),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plain(line: &Line<'_>) -> String {
        line.spans
            .iter()
            .map(|span| span.content.as_ref())
            .collect()
    }

    #[test]
    fn keeps_styles_and_drops_other_escapes() {
        let line = parse_line("\x1b[1;31mred\x1b[0m ok\x1b[2J\x1b]0;title\x07 \x07end");
        assert_eq!(plain(&line), "red ok end");
        assert_eq!(line.spans[0].style.fg, Some(Color::Red));
        assert!(line.spans[0].style.add_modifier.contains(Modifier::BOLD));
        assert_eq!(line.spans[1].style, Style::default());
    }

    #[test]
    fn reads_256_and_truecolor() {
        let line = parse_line("\x1b[38;5;200ma\x1b[48;2;1;2;3mb");
        assert_eq!(line.spans[0].style.fg, Some(Color::Indexed(200)));
        assert_eq!(line.spans[1].style.bg, Some(Color::Rgb(1, 2, 3)));
        assert_eq!(line.spans[1].style.fg, Some(Color::Indexed(200)));
    }

    #[test]
    fn faint_pairs_with_normal_intensity() {
        let line = parse_line("\x1b[2mdim\x1b[22mnorm");
        assert!(line.spans[0].style.add_modifier.contains(Modifier::DIM));
        assert!(!line.spans[1].style.add_modifier.contains(Modifier::DIM));
    }

    #[test]
    fn degrades_sgr_colours_and_expands_tabs_to_next_stop() {
        let no_color = parse_line_in("\x1b[1;38;2;255;0;0mhi\x1b[0m", ColorMode::NoColor);
        assert_eq!(no_color.spans[0].style.fg, None);
        assert!(
            no_color.spans[0]
                .style
                .add_modifier
                .contains(Modifier::BOLD)
        );

        let ansi256 = parse_line_in("\x1b[38;2;255;0;0mhi", ColorMode::Ansi256);
        assert!(matches!(ansi256.spans[0].style.fg, Some(Color::Indexed(_))));

        let tabbed = parse_line("a\tb\tcd\te");
        assert_eq!(plain(&tabbed), "a   b   cd  e");
    }
}
