//! Label text: markup stripping, entity decoding, wrapping and truncation.

use super::width::{measured, string_width};
use crate::theme::glyphs;

/// Node labels wrap to at most this many display columns per line ...
pub(super) const WRAP_WIDTH: usize = 24;
/// ... and at most this many lines; overflow is truncated with an ellipsis.
pub(super) const MAX_LINES: usize = 4;
/// Edge labels are truncated to this many columns.
pub(super) const MAX_LABEL: usize = 28;

/// Identifier-boundary characters preferred as break points when a single word is too wide.
const LABEL_BREAK_CHARS: [char; 4] = ['_', '-', '.', '/'];
const ENTITY_LOOKAHEAD: usize = 10;

pub(super) fn ascii_lower(s: &str) -> String {
    s.to_ascii_lowercase()
}

pub(super) fn ascii_upper(s: &str) -> String {
    s.to_ascii_uppercase()
}

/// C0 and C1 controls, less `\t\n\r`.
fn is_stripped_control(c: char) -> bool {
    matches!(c, '\0'..='\u{8}' | '\u{b}' | '\u{c}' | '\u{e}'..='\u{1f}' | '\u{7f}'..='\u{9f}')
}

pub(super) fn strip_controls(src: &str) -> String {
    src.chars().filter(|c| !is_stripped_control(*c)).collect()
}

/// Source lines like Rust's `str::lines()`: `\n` splits, a trailing `\r` goes, no final empty line.
pub(super) fn src_lines(src: &str) -> Vec<&str> {
    let mut out: Vec<&str> = src
        .split('\n')
        .map(|l| l.strip_suffix('\r').unwrap_or(l))
        .collect();
    if out.last() == Some(&"") {
        out.pop();
    }
    out
}

/// Matches Rust's `char::is_alphanumeric`.
pub(super) fn is_alphanumeric(c: char) -> bool {
    c.is_alphanumeric()
}

pub(super) fn is_id_char(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// Whitespace as JavaScript's `\s` sees it.
pub(super) fn is_js_space(c: char) -> bool {
    c.is_whitespace() || c == '\u{feff}'
}

/// `s.split(/\s+/).filter(non-empty)`.
pub(super) fn words(s: &str) -> Vec<&str> {
    s.split(is_js_space).filter(|w| !w.is_empty()).collect()
}

pub(super) fn first_word(s: &str) -> &str {
    words(s).first().copied().unwrap_or("")
}

/// JavaScript's `String.prototype.trim`.
pub(super) fn trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

fn decode_entity_body(body: &str) -> Option<char> {
    match body {
        "lt" => return Some('<'),
        "gt" => return Some('>'),
        "amp" => return Some('&'),
        "quot" => return Some('"'),
        "apos" => return Some('\''),
        _ => {}
    }
    let num = body.strip_prefix('#')?;
    let (hex, digits) = match num.strip_prefix(['x', 'X']) {
        Some(rest) => (true, rest),
        None => (false, num),
    };
    let radix = if hex { 16 } else { 10 };
    if digits.is_empty() || !digits.chars().all(|c| c.is_digit(radix)) {
        return None;
    }
    let code = u32::from_str_radix(digits, radix).ok()?;
    if code < 0x20 || (0x7f..=0x9f).contains(&code) {
        return None;
    }
    char::from_u32(code)
}

/// Decodes HTML entities once, in one pass: `&amp;lt;` becomes the literal `&lt;`.
pub(super) fn decode_html_entities(s: &str) -> String {
    if !s.contains('&') {
        return s.to_string();
    }
    let chars: Vec<char> = s.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] != '&' {
            out.push(chars[i]);
            i += 1;
            continue;
        }
        let hi = (i + 1 + ENTITY_LOOKAHEAD).min(chars.len());
        let semi = (i + 1..hi).find(|&j| chars[j] == ';');
        let decoded =
            semi.and_then(|j| decode_entity_body(&chars[i + 1..j].iter().collect::<String>()));
        match (decoded, semi) {
            (Some(c), Some(j)) => {
                out.push(c);
                i = j + 1;
            }
            _ => {
                out.push('&');
                i += 1;
            }
        }
    }
    out
}

/// Strips markdown emphasis from a `` `backtick` `` label string.
fn strip_markdown(s: &str) -> String {
    let no_code: String = s.chars().filter(|c| *c != '`').collect();
    let no_strong = no_code.replace("**", "").replace("__", "");
    let chars: Vec<char> = no_strong.chars().collect();
    let mut out = String::new();
    for (i, &c) in chars.iter().enumerate() {
        let in_word = i > 0
            && is_alphanumeric(chars[i - 1])
            && chars.get(i + 1).is_some_and(|n| is_alphanumeric(*n));
        if (c == '*' || c == '_') && !in_word {
            continue;
        }
        out.push(c);
    }
    trim(&out).to_string()
}

const HTML_FORMAT_TAGS: [&str; 25] = [
    "b", "strong", "i", "em", "u", "s", "strike", "del", "ins", "mark", "small", "big", "sub",
    "sup", "code", "kbd", "samp", "var", "tt", "span", "font", "q", "abbr", "cite", "pre",
];

/// Reads a tag starting at `start`: its name and the index after `>`.
fn html_tag_at(chars: &[char], start: usize) -> Option<(String, usize)> {
    let mut i = start + 1;
    if chars.get(i) == Some(&'/') {
        i += 1;
    }
    let name_start = i;
    while i < chars.len() && chars[i].is_ascii_alphanumeric() {
        i += 1;
    }
    if i == name_start {
        return None;
    }
    let name: String = chars[name_start..i].iter().collect();
    while i < chars.len() && chars[i] != '>' {
        if chars[i] == '<' {
            return None;
        }
        i += 1;
    }
    (chars.get(i) == Some(&'>')).then_some((name, i + 1))
}

fn strip_html_tags(s: &str) -> String {
    let chars: Vec<char> = s.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '<'
            && let Some((name, end)) = html_tag_at(&chars, i)
        {
            let lower = name.to_ascii_lowercase();
            if lower == "br" {
                out.push(' ');
                i = end;
                continue;
            }
            if HTML_FORMAT_TAGS.contains(&lower.as_str()) {
                i = end;
                continue;
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

fn unwrap_pair<'a>(s: &'a str, open: &str, close: &str) -> Option<&'a str> {
    if s.len() >= open.len() + close.len() && s.starts_with(open) && s.ends_with(close) {
        Some(&s[open.len()..s.len() - close.len()])
    } else {
        None
    }
}

/// Normalises raw label text: strips markup, unquotes, decodes entities.
pub(super) fn clean_label(raw: &str) -> String {
    let stripped = strip_html_tags(trim(raw));
    let trimmed = trim(&stripped);
    let unquoted = trim(
        unwrap_pair(trimmed, "\"", "\"")
            .or_else(|| unwrap_pair(trimmed, "'", "'"))
            .unwrap_or(trimmed),
    );
    match unwrap_pair(unquoted, "`", "`") {
        Some(md) => decode_html_entities(&strip_markdown(trim(md))),
        None => decode_html_entities(unquoted),
    }
}

fn last_break(s: &str) -> Option<usize> {
    s.char_indices()
        .filter(|(_, c)| LABEL_BREAK_CHARS.contains(c))
        .map(|(i, _)| i)
        .next_back()
}

/// Wraps a label to `width` columns over at most `max_lines` lines, truncating the last line with an ellipsis.
pub(super) fn wrap_label(label: &str, width: usize, max_lines: usize) -> Vec<String> {
    let width = width.max(1);
    let mut lines: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut cur_w = 0;

    for word in words(label) {
        let ww = string_width(word);
        if ww > width {
            if !cur.is_empty() {
                lines.push(std::mem::take(&mut cur));
            }
            let mut chunk = String::new();
            let mut chunk_w = 0;
            for (ch, cw) in measured(word) {
                if chunk_w + cw > width && !chunk.is_empty() {
                    let p = last_break(&chunk);
                    let carry = p.map_or(String::new(), |p| chunk[p + 1..].to_string());
                    lines.push(match p {
                        Some(p) => chunk[..=p].to_string(),
                        None => chunk.clone(),
                    });
                    chunk_w = string_width(&carry);
                    chunk = carry;
                }
                chunk.push_str(ch);
                chunk_w += cw;
            }
            cur = chunk;
            cur_w = chunk_w;
        } else if cur.is_empty() {
            cur = word.to_string();
            cur_w = ww;
        } else if cur_w + 1 + ww <= width {
            cur.push(' ');
            cur.push_str(word);
            cur_w += 1 + ww;
        } else {
            lines.push(std::mem::replace(&mut cur, word.to_string()));
            cur_w = ww;
        }
    }
    if !cur.is_empty() {
        lines.push(cur);
    }
    if lines.is_empty() {
        lines.push(String::new());
    }
    if lines.len() > max_lines {
        lines.truncate(max_lines);
        let mark = glyphs::set().ellipsis;
        let target = width.saturating_sub(string_width(mark)).max(1);
        let mut s = String::new();
        let mut sw = 0;
        if let Some(last) = lines.last() {
            for (ch, cw) in measured(last) {
                if sw + cw > target {
                    break;
                }
                s.push_str(ch);
                sw += cw;
            }
        }
        s.push_str(mark);
        if let Some(last) = lines.last_mut() {
            *last = s;
        }
    }
    lines
}

/// Truncates to `inner` columns, leaving room for the ellipsis.
pub(super) fn fit_label(label: &str, inner: usize) -> String {
    if string_width(label) <= inner {
        return label.to_string();
    }
    let mark = glyphs::set().ellipsis;
    let mut out = String::new();
    let mut used = 0;
    for (c, cw) in measured(label) {
        if used + cw + string_width(mark) > inner {
            break;
        }
        out.push_str(c);
        used += cw;
    }
    out.push_str(mark);
    out
}
