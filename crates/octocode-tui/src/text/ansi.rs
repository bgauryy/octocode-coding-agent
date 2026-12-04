//! SGR-styled terminal text (what a feature component renders) as styled spans. Only styling survives: colours,
//! bold, dim, italic, underline, reverse and strike-through. Every other escape sequence and control character is
//! dropped, so text from a feature cannot move the cursor or write to the terminal.

use ratatui::style::{Color, Modifier, Style};
use ratatui::text::{Line, Span};

/// One row of SGR text as a styled line.
pub fn parse_line(text: &str) -> Line<'static> {
    let mut spans: Vec<Span<'static>> = Vec::new();
    let mut style = Style::default();
    let mut run = String::new();
    let mut chars = text.chars().peekable();
    let flush = |run: &mut String, style: Style, spans: &mut Vec<Span<'static>>| {
        if !run.is_empty() {
            spans.push(Span::styled(std::mem::take(run), style));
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
                        flush(&mut run, style, &mut spans);
                        style = apply_sgr(style, &params);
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
            '\t' => run.push_str("    "),
            ch if ch.is_control() => {}
            ch => run.push(ch),
        }
    }
    flush(&mut run, style, &mut spans);
    Line::from(spans)
}

fn apply_sgr(mut style: Style, params: &str) -> Style {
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
            30..=37 => style = style.fg(Color::Indexed(u8::try_from(code - 30).unwrap_or(0))),
            90..=97 => style = style.fg(Color::Indexed(u8::try_from(code - 90 + 8).unwrap_or(0))),
            40..=47 => style = style.bg(Color::Indexed(u8::try_from(code - 40).unwrap_or(0))),
            100..=107 => {
                style = style.bg(Color::Indexed(u8::try_from(code - 100 + 8).unwrap_or(0)));
            }
            39 => style.fg = None,
            49 => style.bg = None,
            38 | 48 => {
                let (color, used) = extended(&codes[at..]);
                at += used;
                if let Some(color) = color {
                    style = if code == 38 {
                        style.fg(color)
                    } else {
                        style.bg(color)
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
        assert_eq!(line.spans[0].style.fg, Some(Color::Indexed(1)));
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
}
