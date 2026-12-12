//! Notice styling roles (`theme/notice.ts`): a command says what it found as a title, label/value rows, warnings and a
//! hint line, and the terminal colours each part by its role with theme tokens. The text itself stays plain; only the
//! interactive status line paints it.
//!
//! The host builds the plain text (`noticeText`); `style_notice` recognises its parts:
//! lines starting with `⚠`, `Usage:`, `Warning:` or `Error:` are all warnings, `→ ` lines are hints, a first line
//! ending in `:` is the title, `label  value` rows get a label, and paths and ids inside values get their own role.

use ratatui::style::Style;
use ratatui::text::{Line, Span};

use crate::protocol::marks;
use crate::theme::{Theme, Token};

/// The role of a part of a notice.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NoticeRole {
    Text,
    Title,
    Label,
    Path,
    Id,
    Warning,
    Error,
    Hint,
}

impl NoticeRole {
    /// The theme token a role paints with.
    pub const fn token(self) -> Token {
        match self {
            Self::Text => Token::Dim,
            Self::Title | Self::Path | Self::Id => Token::Accent,
            Self::Label | Self::Hint => Token::Muted,
            Self::Warning => Token::Warning,
            Self::Error => Token::Error,
        }
    }
}

fn is_word(ch: char) -> bool {
    ch.is_ascii_alphanumeric() || ch == '_'
}

fn is_path_char(ch: char) -> bool {
    is_word(ch) || matches!(ch, '.' | '@' | '~' | '+' | '-')
}

/// The end (in chars) of a path match starting at `start`, as the `PATH` pattern matches it.
fn match_path(chars: &[char], start: usize) -> Option<usize> {
    let candidates: &[usize] = match chars.get(start) {
        Some('~') => &[1, 0],
        Some('.') if chars.get(start + 1) == Some(&'.') => &[2, 1, 0],
        Some('.') => &[1, 0],
        _ => &[0],
    };
    for prefix in candidates {
        let slash = start + prefix;
        if chars.get(slash) != Some(&'/') {
            continue;
        }
        let mut end = slash + 1;
        let first = chars[end..]
            .iter()
            .take_while(|c| is_path_char(**c))
            .count();
        if first == 0 {
            continue;
        }
        end += first;
        while chars.get(end) == Some(&'/') {
            end += 1;
            end += chars[end..]
                .iter()
                .take_while(|c| is_path_char(**c))
                .count();
        }
        return Some(end);
    }
    None
}

/// The end of an id match starting at `start`: `#12`, `AB123`, `pid 42`, not inside a word or path.
fn match_id(chars: &[char], start: usize) -> Option<usize> {
    let digits = |from: usize| {
        chars[from.min(chars.len())..]
            .iter()
            .take_while(|c| c.is_ascii_digit())
            .count()
    };
    let boundary = |end: usize| !chars.get(end).is_some_and(|c| is_word(*c) || *c == '/');
    let first = *chars.get(start)?;
    if first == '#' {
        let count = digits(start + 1);
        let end = start + 1 + count;
        return (count > 0 && boundary(end)).then_some(end);
    }
    if first.is_ascii_uppercase() {
        let letters = chars[start..]
            .iter()
            .take_while(|c| c.is_ascii_uppercase())
            .count();
        if (1..=3).contains(&letters) {
            let count = digits(start + letters);
            let end = start + letters + count;
            if (1..=6).contains(&count) && boundary(end) {
                return Some(end);
            }
        }
        return None;
    }
    if chars[start..].starts_with(&['p', 'i', 'd', ' ']) {
        let count = digits(start + 4);
        let end = start + 4 + count;
        return (count > 0 && boundary(end)).then_some(end);
    }
    None
}

/// Every non-overlapping match of one pattern, scanning left to right.
fn scan(
    chars: &[char],
    matcher: fn(&[char], usize) -> Option<usize>,
    role: NoticeRole,
) -> Vec<(usize, usize, NoticeRole)> {
    let mut found = Vec::new();
    let mut index = 0;
    while index < chars.len() {
        let before_ok = index == 0 || !(is_word(chars[index - 1]) || chars[index - 1] == '/');
        match before_ok.then(|| matcher(chars, index)).flatten() {
            Some(end) => {
                found.push((index, end, role));
                index = end;
            }
            None => index += 1,
        }
    }
    found
}

/// A value with its ids and paths set apart (`paintValue`).
fn value_parts(text: &str) -> Vec<(NoticeRole, String)> {
    let chars: Vec<char> = text.chars().collect();
    let mut spans = scan(&chars, match_id, NoticeRole::Id);
    spans.extend(scan(&chars, match_path, NoticeRole::Path));
    spans.sort_by_key(|(at, _, _)| *at);
    let mut parts = Vec::new();
    let mut cursor = 0;
    let push = |parts: &mut Vec<(NoticeRole, String)>, role, from: usize, to: usize| {
        if to > from {
            parts.push((role, chars[from..to].iter().collect()));
        }
    };
    for (at, end, role) in spans {
        if at < cursor {
            continue;
        }
        push(&mut parts, NoticeRole::Text, cursor, at);
        push(&mut parts, role, at, end);
        cursor = end;
    }
    push(&mut parts, NoticeRole::Text, cursor, chars.len());
    parts
}

/// `(indent bytes, label bytes, separator bytes, separator is a colon)` of a `label: ` or `label  value` row.
fn match_row(line: &str) -> Option<(usize, usize, usize, bool)> {
    let indent = line.len() - line.trim_start_matches(char::is_whitespace).len();
    let rest = &line[indent..];
    let mut chars = rest.char_indices();
    let (_, first) = chars.next()?;
    if !first.is_ascii_alphabetic() {
        return None;
    }
    let in_label = |c: char| is_word(c) || matches!(c, ' ' | '.' | '/' | '-');
    let mut label_end = first.len_utf8();
    for length in 1..=31 {
        let after = &rest[label_end..];
        if let Some(tail) = after.strip_prefix(':')
            && tail.chars().next().is_none_or(|c| !c.is_whitespace())
        {
            return Some((indent, label_end, 1, true));
        }
        // `\s{2,}` counts characters: one wide space is not a column gap.
        if after.chars().take_while(|c| c.is_whitespace()).count() >= 2 {
            let gap = after.len() - after.trim_start_matches(char::is_whitespace).len();
            return Some((indent, label_end, gap, false));
        }
        if length == 31 {
            return None;
        }
        let next = after.chars().next().filter(|c| in_label(*c))?;
        label_end += next.len_utf8();
    }
    None
}

/// `(indent, label, gap)` in bytes of a `label  value` row, a label split from its value by two or more spaces.
pub fn gap_row(line: &str) -> Option<(usize, usize, usize)> {
    match_row(line)
        .filter(|(_, _, _, colon)| !colon)
        .map(|(indent, label, gap, _)| (indent, label, gap))
}

/// The role-tagged parts of every line of `text`. Text carrying escape codes (links) is left as it is.
pub fn notice_parts(text: &str) -> Vec<Vec<(NoticeRole, String)>> {
    if text.contains('\x1b') {
        return text
            .split('\n')
            .map(|line| vec![(NoticeRole::Text, line.to_string())])
            .collect();
    }
    let lines: Vec<&str> = text.split('\n').collect();
    lines
        .iter()
        .enumerate()
        .map(|(index, line)| {
            if line.is_empty() {
                return Vec::new();
            }
            let trimmed = line.trim_start();
            if trimmed.starts_with(marks::FAILURE[0]) {
                return vec![(NoticeRole::Error, (*line).to_string())];
            }
            if marks::WARNING
                .iter()
                .chain(&["Usage:", "Warning:", "Error:"])
                .any(|prefix| trimmed.starts_with(prefix))
            {
                return vec![(NoticeRole::Warning, (*line).to_string())];
            }
            if line.starts_with(marks::HINT) {
                return vec![(NoticeRole::Hint, (*line).to_string())];
            }
            if index == 0 && lines.len() > 1 && line.ends_with(':') {
                return vec![(NoticeRole::Title, (*line).to_string())];
            }
            if let Some((indent, label, separator, colon)) = match_row(line)
                && (index > 0 || lines.len() == 1 || line.ends_with(':'))
            {
                let mut parts = Vec::new();
                if indent > 0 {
                    parts.push((NoticeRole::Text, line[..indent].to_string()));
                }
                let label_end = indent + label;
                parts.push((NoticeRole::Label, line[indent..label_end].to_string()));
                let separator_end = label_end + separator;
                if colon {
                    parts.push((NoticeRole::Text, ":".to_string()));
                } else {
                    parts.push((NoticeRole::Text, line[label_end..separator_end].to_string()));
                }
                parts.extend(value_parts(&line[separator_end..]));
                return parts;
            }
            value_parts(line)
        })
        .collect()
}

/// `text` as styled lines in the theme's colours.
pub fn style_notice(text: &str, theme: &Theme) -> Vec<Line<'static>> {
    notice_parts(text)
        .into_iter()
        .map(|parts| {
            Line::from(
                parts
                    .into_iter()
                    .map(|(role, part)| {
                        let style = if text.contains('\x1b') {
                            Style::default()
                        } else {
                            theme.style(role.token())
                        };
                        Span::styled(part, style)
                    })
                    .collect::<Vec<_>>(),
            )
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::theme::ColorMode;

    fn roles(text: &str) -> Vec<Vec<(NoticeRole, String)>> {
        notice_parts(text)
    }

    #[test]
    fn warning_lines_all_use_the_warning_role() {
        for line in [
            "⚠ careful",
            "  ⚠ indented",
            "Usage: /x",
            "Warning: y",
            "Error: z",
        ] {
            assert_eq!(
                roles(line),
                vec![vec![(NoticeRole::Warning, line.to_string())]],
                "{line}"
            );
        }
        assert_eq!(
            roles("→ next"),
            vec![vec![(NoticeRole::Hint, "→ next".to_string())]]
        );
    }

    #[test]
    fn a_title_and_rows_get_their_roles() {
        let parts = roles("Session:\n  id    #42\n  file  ~/a/b.txt and more");
        assert_eq!(parts[0], vec![(NoticeRole::Title, "Session:".to_string())]);
        assert_eq!(
            parts[1],
            vec![
                (NoticeRole::Text, "  ".to_string()),
                (NoticeRole::Label, "id".to_string()),
                (NoticeRole::Text, "    ".to_string()),
                (NoticeRole::Id, "#42".to_string()),
            ]
        );
        assert_eq!(
            parts[2],
            vec![
                (NoticeRole::Text, "  ".to_string()),
                (NoticeRole::Label, "file".to_string()),
                (NoticeRole::Text, "  ".to_string()),
                (NoticeRole::Path, "~/a/b.txt".to_string()),
                (NoticeRole::Text, " and more".to_string()),
            ]
        );
    }

    #[test]
    fn a_single_line_label_with_a_colon_is_a_row() {
        let parts = roles("Cwd:/tmp/x");
        assert_eq!(
            parts[0],
            vec![
                (NoticeRole::Label, "Cwd".to_string()),
                (NoticeRole::Text, ":".to_string()),
                (NoticeRole::Path, "/tmp/x".to_string()),
            ]
        );
        // A colon followed by a space is not a row separator.
        assert_eq!(
            roles("Note: hello")[0],
            vec![(NoticeRole::Text, "Note: hello".to_string())]
        );
    }

    #[test]
    fn ids_and_paths_are_recognised_only_at_word_boundaries() {
        let parts = roles("see pid 77 and AB123 in ./src/a.rs, not xAB123 or a/b")[0].clone();
        let kinds: Vec<(NoticeRole, &str)> = parts.iter().map(|(r, t)| (*r, t.as_str())).collect();
        assert!(kinds.contains(&(NoticeRole::Id, "pid 77")));
        assert!(kinds.contains(&(NoticeRole::Id, "AB123")));
        assert!(kinds.contains(&(NoticeRole::Path, "./src/a.rs")));
        assert!(
            !kinds
                .iter()
                .any(|(r, t)| *r == NoticeRole::Id && t.contains("xAB"))
        );
        assert!(
            !kinds
                .iter()
                .any(|(r, t)| *r == NoticeRole::Path && *t == "/b")
        );
        let rejoined: String = parts.iter().map(|(_, t)| t.as_str()).collect();
        assert_eq!(
            rejoined,
            "see pid 77 and AB123 in ./src/a.rs, not xAB123 or a/b"
        );
    }

    #[test]
    fn escape_coded_text_is_left_alone() {
        let styled = style_notice(
            "\x1b]8;;http://x\x1b\\link\x1b]8;;\x1b\\",
            &Theme::default(),
        );
        assert_eq!(styled.len(), 1);
        assert_eq!(styled[0].spans.len(), 1);
        assert_eq!(styled[0].spans[0].style, Style::default());
    }

    #[test]
    fn roles_paint_with_their_tokens() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let lines = style_notice("Title:\n  key  /a/b\n→ go", &theme);
        assert_eq!(lines.len(), 3);
        assert_eq!(lines[0].spans[0].style, theme.style(Token::Accent));
        assert_eq!(lines[1].spans[1].style, theme.style(Token::Muted));
        assert_eq!(lines[1].spans[3].style, theme.style(Token::Accent));
        assert_eq!(lines[2].spans[0].style, theme.style(Token::Muted));
        let none = Theme::octocode_dark(ColorMode::NoColor);
        let plain = style_notice("⚠ hot", &none);
        assert_eq!(plain[0].spans[0].style, Style::default());
    }

    #[test]
    fn one_wide_space_is_not_a_column_gap() {
        // U+3000 is one character of three bytes: `\s{2,}` does not match it, so the line is a plain value.
        let parts = roles("a\u{3000}b\nkey\u{3000}\u{3000}#7");
        assert!(parts[0].iter().all(|(role, _)| *role != NoticeRole::Label));
        assert_eq!(parts[1][0], (NoticeRole::Label, "key".to_string()));
        assert_eq!(parts[1][2], (NoticeRole::Id, "#7".to_string()));
        // Non-ASCII text never splits inside a character.
        let rejoined: String = parts[1].iter().map(|(_, text)| text.as_str()).collect();
        assert_eq!(rejoined, "key\u{3000}\u{3000}#7");
    }

    #[test]
    fn notices_draw_into_a_buffer_at_narrow_and_wide_widths() {
        use ratatui::buffer::Buffer;
        use ratatui::layout::Rect;
        use ratatui::widgets::{Paragraph, Widget};
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let text = "Files:\n  name  ~/a/プロ.rs 名前\n  ⚠ 🦑 big\n→ /files";
        for width in [4u16, 12, 40] {
            let area = Rect::new(0, 0, width, 4);
            let mut styled = Buffer::empty(area);
            Paragraph::new(style_notice(text, &theme)).render(area, &mut styled);
            let mut plain = Buffer::empty(area);
            Paragraph::new(text).render(area, &mut plain);
            for y in 0..4 {
                for x in 0..width {
                    assert_eq!(
                        styled[(x, y)].symbol(),
                        plain[(x, y)].symbol(),
                        "({x}, {y}) at {width} cells"
                    );
                }
            }
        }
        // The label paints muted, the path in the row in the accent, the warning line in the warning colour.
        let area = Rect::new(0, 0, 40, 4);
        let mut buffer = Buffer::empty(area);
        Paragraph::new(style_notice(text, &theme)).render(area, &mut buffer);
        assert_eq!(Some(buffer[(2, 1)].fg), theme.style(Token::Muted).fg);
        assert_eq!(buffer[(8, 1)].symbol(), "~");
        assert_eq!(Some(buffer[(8, 1)].fg), theme.style(Token::Accent).fg);
        assert_eq!(Some(buffer[(2, 2)].fg), theme.style(Token::Warning).fg);
    }

    #[test]
    fn empty_lines_stay_empty() {
        let lines = style_notice("A:\n\nb  c", &Theme::default());
        assert_eq!(lines.len(), 3);
        assert!(lines[1].spans.is_empty());
    }
}
