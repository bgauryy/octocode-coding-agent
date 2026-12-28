//! Lexical reading of a command line: masking quotes and heredocs, splitting at operators, and walking past wrappers.
//! Ports `packages/common/src/shell-words.ts`, `shell/words.ts` and `shell/wrapper-options.ts`; the lists come from
//! `tables.rs`.

use super::tables::TABLES;
use crate::static_regex;
use regex::Regex;
use std::sync::LazyLock;

const HIDDEN_BASE: u32 = 0xe000;

/// JavaScript's `\s`.
pub(super) fn js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{b}' | '\u{c}' | '\r' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

fn is_operator(c: char) -> bool {
    js_space(c) || matches!(c, ';' | '&' | '|' | '(' | ')' | '`' | '<' | '>' | '$')
}

fn shifted(c: char) -> char {
    char::from_u32((HIDDEN_BASE + c as u32) & 0xffff).unwrap_or(c)
}

/// A `~` that was quoted or escaped: a file name, not the home folder.
pub(crate) const LITERAL_TILDE: char = '\u{e07e}';

/// Whitespace, operators and `~` shifted into the private-use block so a quoted string stays one plain word.
pub(crate) fn hide(text: &str) -> String {
    text.chars()
        .map(|c| {
            if is_operator(c) || c == '~' {
                shifted(c)
            } else {
                c
            }
        })
        .collect()
}

pub(crate) fn unhide(text: &str) -> String {
    text.chars()
        .map(|c| {
            if ('\u{e000}'..='\u{e07f}').contains(&c) {
                char::from_u32(c as u32 - HIDDEN_BASE).unwrap_or(c)
            } else {
                c
            }
        })
        .collect()
}

/// The text bash makes of an ANSI-C quoted body (between `$'` and `'`); `None` for `\c`, `\u` and `\U`.
pub(crate) fn ansi_c(body: &str) -> Option<String> {
    let chars: Vec<char> = body.chars().collect();
    let mut out = String::new();
    let mut at = 0;
    while at < chars.len() {
        if chars[at] != '\\' || at + 1 >= chars.len() {
            out.push(chars[at]);
            at += 1;
            continue;
        }
        at += 1;
        let next = chars[at];
        let simple = match next {
            'a' => Some('\u{7}'),
            'b' => Some('\u{8}'),
            'e' | 'E' => Some('\u{1b}'),
            'f' => Some('\u{c}'),
            'n' => Some('\n'),
            'r' => Some('\r'),
            't' => Some('\t'),
            'v' => Some('\u{b}'),
            '\\' => Some('\\'),
            '\'' => Some('\''),
            '"' => Some('"'),
            '?' => Some('?'),
            _ => None,
        };
        if let Some(c) = simple {
            out.push(c);
            at += 1;
            continue;
        }
        if matches!(next, 'c' | 'u' | 'U') {
            return None;
        }
        let octal: String = chars[at..]
            .iter()
            .take(3)
            .take_while(|c| matches!(**c, '0'..='7'))
            .collect();
        if !octal.is_empty() {
            let value = u32::from_str_radix(&octal, 8).unwrap_or(0) & 0xff;
            out.push(char::from_u32(value).unwrap_or('\u{fffd}'));
            at += octal.len();
            continue;
        }
        if next == 'x' {
            let hex: String = chars[at + 1..]
                .iter()
                .take(2)
                .take_while(|c| c.is_ascii_hexdigit())
                .collect();
            if !hex.is_empty() {
                let value = u32::from_str_radix(&hex, 16).unwrap_or(0) & 0xff;
                out.push(char::from_u32(value).unwrap_or('\u{fffd}'));
                at += 1 + hex.len();
                continue;
            }
        }
        out.push('\\');
        out.push(next);
        at += 1;
    }
    if let Some(nul) = out.find('\0') {
        out.truncate(nul);
    }
    Some(out)
}

fn ansi_c_end(command: &[char], start: usize) -> usize {
    let mut at = start;
    while at < command.len() {
        if command[at] == '\\' {
            at += 1;
        } else if command[at] == '\'' {
            return at;
        }
        at += 1;
    }
    command.len()
}

fn comment_at(command: &[char], index: usize) -> bool {
    index == 0
        || (matches!(
            command[index - 1],
            ' ' | '\t' | '\n' | '\r' | '\u{b}' | '\u{c}' | ';' | '&' | '|' | '(' | ')'
        ) && (index < 2 || command[index - 2] != '\\'))
}

fn substitution_end(command: &[char], start: usize) -> usize {
    if command[start] == '`' {
        return command[start + 1..]
            .iter()
            .position(|c| *c == '`')
            .map_or(command.len(), |at| start + 1 + at);
    }
    let mut depth = 0i32;
    let mut at = start + 1;
    while at < command.len() {
        match command[at] {
            '\\' => at += 1,
            '(' => depth += 1,
            ')' => {
                depth -= 1;
                if depth == 0 {
                    return at;
                }
            }
            _ => {}
        }
        at += 1;
    }
    command.len()
}

fn starts_with_at(chars: &[char], at: usize, needle: &str) -> bool {
    needle
        .chars()
        .enumerate()
        .all(|(offset, c)| chars.get(at + offset) == Some(&c))
}

fn substitutions_in(text: &str) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    let mut found = Vec::new();
    let mut at = 0;
    while at < chars.len() {
        if chars[at] == '\\' {
            at += 1;
        } else if starts_with_at(&chars, at, "$(") || chars[at] == '`' {
            let end = substitution_end(&chars, at);
            let from = at + if chars[at] == '`' { 1 } else { 2 };
            found.push(chars[from.min(end)..end].iter().collect());
            at = end;
        }
        at += 1;
    }
    found
}

/// `^<<(-?)[ \t]*(['"]?)([\w.-]+)\2` at `index`: the length of the match, its tag, whether it is `<<-`, whether quoted.
fn heredoc_at(chars: &[char], index: usize) -> Option<(usize, String, bool, bool)> {
    if chars.get(index) != Some(&'<') || chars.get(index + 1) != Some(&'<') {
        return None;
    }
    let mut at = index + 2;
    let tabs = chars.get(at) == Some(&'-');
    if tabs {
        at += 1;
    }
    while matches!(chars.get(at), Some(' ' | '\t')) {
        at += 1;
    }
    let quote = chars.get(at).copied().filter(|c| matches!(c, '\'' | '"'));
    if quote.is_some() {
        at += 1;
    }
    let from = at;
    while chars
        .get(at)
        .is_some_and(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-'))
    {
        at += 1;
    }
    if at == from {
        return None;
    }
    let tag: String = chars[from..at].iter().collect();
    if let Some(q) = quote {
        if chars.get(at) != Some(&q) {
            return None;
        }
        at += 1;
    }
    Some((at - index, tag, tabs, quote.is_some()))
}

struct Pending {
    tag: String,
    tabs: bool,
    index: usize,
    literal: bool,
}

/// The command with quotes removed (their content one word, operators hidden), comments dropped and each heredoc a
/// `\u{2}<index>` word whose body is pushed onto `bodies`.
pub(crate) fn mask(command: &str, bodies: &mut Vec<String>) -> String {
    mask_at(command, bodies, 0)
}

/// Substitutions nested deeper than this are not read: the command is masked as a redirection, which refuses it.
const MAX_MASK_DEPTH: usize = 32;

fn mask_at(command: &str, bodies: &mut Vec<String>, depth: usize) -> String {
    if depth >= MAX_MASK_DEPTH {
        return " > ".to_owned();
    }
    let chars: Vec<char> = command.chars().collect();
    let mut out = String::new();
    let mut heredocs: Vec<Pending> = Vec::new();
    let mut index = 0;
    while index < chars.len() {
        let c = chars[index];
        if c == '\n' && !heredocs.is_empty() {
            out.push('\n');
            index += 1;
            let mut lines: Vec<String> = Vec::new();
            let mut read: Vec<Pending> = Vec::new();
            while !heredocs.is_empty() && index < chars.len() {
                let stop = chars[index..]
                    .iter()
                    .position(|c| *c == '\n')
                    .map_or(chars.len(), |at| index + at);
                let line: String = chars[index..stop].iter().collect();
                index = stop + 1;
                let tabs = heredocs[0].tabs;
                let candidate = if tabs {
                    line.trim_start_matches('\t')
                } else {
                    line.as_str()
                };
                if candidate == heredocs[0].tag {
                    let done = heredocs.remove(0);
                    set_body(bodies, done.index, std::mem::take(&mut lines).join("\n"));
                    read.push(done);
                } else {
                    lines.push(line);
                }
            }
            if !heredocs.is_empty() {
                let first = heredocs.remove(0);
                set_body(bodies, first.index, lines.join("\n"));
                read.push(first);
            }
            for done in read {
                if !done.literal {
                    let body = bodies.get(done.index).cloned().unwrap_or_default();
                    for inner in substitutions_in(&body) {
                        out.push('(');
                        out.push_str(&mask_at(&inner, bodies, depth + 1));
                        out.push(')');
                    }
                }
            }
            continue;
        }
        if c == '\\' {
            let next = chars.get(index + 1).copied().unwrap_or('\0');
            if chars.get(index + 1).is_none() {
                out.push_str(&hide(""));
            } else if next == '\n' {
                out.push(' ');
            } else {
                out.push_str(&hide(&next.to_string()));
            }
            index += 2;
            continue;
        }
        if c == '#' && comment_at(&chars, index) {
            index = chars[index..]
                .iter()
                .position(|c| *c == '\n')
                .map_or(chars.len(), |at| index + at);
            continue;
        }
        if c == '$' && chars.get(index + 1) == Some(&'\'') {
            let stop = ansi_c_end(&chars, index + 2);
            let body: String = chars[(index + 2).min(chars.len())..stop].iter().collect();
            let decoded = hide(&ansi_c(&body).unwrap_or_else(|| body.clone()));
            out.push_str(&if decoded.is_empty() {
                hide(" ")
            } else {
                decoded
            });
            index = stop + 1;
            continue;
        }
        if c == '$' && chars.get(index + 1) == Some(&'"') {
            index += 1;
            continue;
        }
        if c == '\'' {
            let stop = chars[index + 1..]
                .iter()
                .position(|c| *c == '\'')
                .map_or(chars.len(), |at| index + 1 + at);
            let body: String = chars[index + 1..stop].iter().collect();
            let hidden = hide(&body);
            out.push_str(&if hidden.is_empty() { hide(" ") } else { hidden });
            index = stop + 1;
            continue;
        }
        if c == '"' {
            let mut body = String::new();
            let mut substitutions: Vec<String> = Vec::new();
            let mut cursor = index + 1;
            while cursor < chars.len() && chars[cursor] != '"' {
                if chars[cursor] == '\\' && cursor + 1 < chars.len() {
                    body.push(chars[cursor + 1]);
                    cursor += 2;
                } else if starts_with_at(&chars, cursor, "$(") || chars[cursor] == '`' {
                    let end = substitution_end(&chars, cursor);
                    let from = cursor + if chars[cursor] == '`' { 1 } else { 2 };
                    substitutions.push(chars[from.min(end)..end].iter().collect());
                    cursor = end + 1;
                } else {
                    body.push(chars[cursor]);
                    cursor += 1;
                }
            }
            let hidden = hide(&body);
            out.push_str(&if hidden.is_empty() { hide(" ") } else { hidden });
            for inner in substitutions {
                out.push('(');
                out.push_str(&mask_at(&inner, bodies, depth + 1));
                out.push(')');
            }
            index = cursor + 1;
            continue;
        }
        if c == '<'
            && index.checked_sub(1).and_then(|at| chars.get(at)) != Some(&'<')
            && chars.get(index + 2) != Some(&'<')
            && let Some((whole, tag, tabs, literal)) = heredoc_at(&chars, index)
        {
            bodies.push(String::new());
            heredocs.push(Pending {
                tag,
                tabs,
                index: bodies.len() - 1,
                literal,
            });
            out.push_str(&format!(" \u{2}{} ", bodies.len() - 1));
            index += whole;
            continue;
        }
        out.push(c);
        index += 1;
    }
    out
}

fn set_body(bodies: &mut Vec<String>, index: usize, text: String) {
    while bodies.len() <= index {
        bodies.push(String::new());
    }
    bodies[index] = text;
}

static SEPARATOR: LazyLock<Regex> = LazyLock::new(|| static_regex(r"\|\||&&|[;&|\n()`]|\$\("));

#[cfg(test)]
pub(crate) fn touch_static_regexes() {
    let _ = &*SEPARATOR;
}

/// `text.split(SEPARATOR)` with the separators kept: parts at even indexes, separators at odd ones.
pub(crate) fn split_separators(text: &str) -> Vec<String> {
    split_at_separators(text, |_, _| true)
}

/// `split_separators` with redirections left whole: the `&` of `2>&1` and the `|` of `>|` separate nothing.
pub(crate) fn split_commands(text: &str) -> Vec<String> {
    split_at_separators(text, |before, separator| match separator {
        "&" => !before.ends_with(['>', '<']),
        "|" => !before.ends_with('>'),
        _ => true,
    })
}

fn split_at_separators(text: &str, separates: impl Fn(&str, &str) -> bool) -> Vec<String> {
    let mut parts = Vec::new();
    let mut last = 0;
    for found in SEPARATOR.find_iter(text) {
        if !separates(&text[..found.start()], found.as_str()) {
            continue;
        }
        parts.push(text[last..found.start()].to_owned());
        parts.push(found.as_str().to_owned());
        last = found.end();
    }
    parts.push(text[last..].to_owned());
    parts
}

/// The most words one brace expansion is read as, and the longest word read for one; past either it stays as written.
const MAX_BRACE_WORDS: usize = 64;
const MAX_BRACE_TEXT: usize = 1024;

/// The first `{a,b}` of `text`: where it starts and ends, and its alternatives.
fn first_brace(text: &str) -> Option<(usize, usize, Vec<&str>)> {
    let starts = text
        .char_indices()
        .filter(|(at, c)| *c == '{' && !text[..*at].ends_with(['$', shifted('$')]));
    for (start, _) in starts {
        let mut depth = 0usize;
        let mut from = start + 1;
        let mut words = Vec::new();
        for (offset, c) in text[start..].char_indices() {
            let at = start + offset;
            match c {
                '{' => depth += 1,
                ',' if depth == 1 => {
                    words.push(&text[from..at]);
                    from = at + 1;
                }
                '}' if depth == 1 => {
                    if words.is_empty() {
                        break;
                    }
                    words.push(&text[from..at]);
                    return Some((start, at + 1, words));
                }
                '}' => depth -= 1,
                _ => {}
            }
        }
    }
    None
}

/// The words bash makes of the comma braces in `text` (`~/{a,b}` is `~/a ~/b`).
pub(crate) fn expand_braces(text: &str) -> Vec<String> {
    if text.len() > MAX_BRACE_TEXT {
        return vec![text.to_owned()];
    }
    let mut pending = vec![text.to_owned()];
    let mut done = Vec::new();
    while let Some(next) = pending.pop() {
        let Some((start, end, words)) = first_brace(&next) else {
            done.push(next);
            continue;
        };
        if pending.len() + done.len() + words.len() > MAX_BRACE_WORDS {
            return vec![text.to_owned()];
        }
        for word in words.iter().rev() {
            pending.push(format!("{}{word}{}", &next[..start], &next[end..]));
        }
    }
    done
}

/// The words of one masked simple command, and apart from them its redirections wherever they stand: an operator
/// without its descriptor (`>`, `>>`, `<`, `<<<`) and then its target, or the word of a heredoc. A copied or closed
/// descriptor (`2>&1`, `<&-`) is neither.
pub(crate) fn split_redirects(part: &str) -> (Vec<String>, Vec<String>) {
    let mut argv = Vec::new();
    let mut redirects: Vec<String> = Vec::new();
    let mut pending: Option<(&str, bool)> = None;
    for token in part.split(js_space).filter(|token| !token.is_empty()) {
        if token.starts_with('\u{2}') {
            redirects.push(token.to_owned());
            continue;
        }
        let mut rest = token;
        while !rest.is_empty() {
            let operator = rest.find(['<', '>']);
            let word = &rest[..operator.unwrap_or(rest.len())];
            if let Some((name, copies)) = pending.take().filter(|_| !word.is_empty()) {
                let descriptor = word.chars().all(|c| c.is_ascii_digit() || c == '-');
                if !(copies && descriptor) {
                    redirects.extend([name.to_owned(), word.to_owned()]);
                }
            } else if !word.is_empty()
                && (operator.is_none() || !word.chars().all(|c| c.is_ascii_digit()))
            {
                argv.push(word.to_owned());
            }
            let Some(at) = operator else {
                break;
            };
            let after = rest[at..].trim_start_matches(['<', '>']);
            let signs = &rest[at..rest.len() - after.len()];
            let name = match signs {
                "<<<" | ">>" | ">" => signs,
                _ => "<",
            };
            pending = Some((name, after.starts_with('&')));
            rest = after.trim_start_matches(['&', '|']);
        }
    }
    (argv, redirects)
}

/// The part of a word after its last `/`.
pub(crate) fn base(token: &str) -> &str {
    token.rsplit('/').next().unwrap_or(token)
}

/// `^\w+=` as JavaScript reads it.
pub(crate) fn is_assignment_word(token: &str) -> bool {
    let name = token.split('=').next().unwrap_or("");
    token.contains('=')
        && !name.is_empty()
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

pub(crate) fn is_wrapper(token: &str) -> bool {
    TABLES.wrappers.contains(base(token))
}

pub(crate) fn leading_operands(wrapper: &str) -> usize {
    TABLES.leading_operands.get(wrapper).copied().unwrap_or(0)
}

/// How many words `option` of `wrapper` spans: 2 when its value is the next word, 1 when it stands alone or carries
/// its value, `None` when the table does not know it.
pub(crate) fn option_width(wrapper: &str, option: &str) -> Option<usize> {
    let values = TABLES.wrapper_option_values.get(wrapper);
    let flags = TABLES.wrapper_flags.get(wrapper);
    if values.is_some_and(|set| set.contains(option)) {
        return Some(2);
    }
    if flags.is_some_and(|set| set.contains(option)) {
        return Some(1);
    }
    if wrapper == "nice"
        && option.len() > 1
        && option.starts_with('-')
        && option[1..].chars().all(|c| c.is_ascii_digit())
    {
        return Some(1);
    }
    if option.starts_with("--") {
        let name = option.split('=').next().unwrap_or(option);
        return (option.contains('=')
            && (values.is_some_and(|set| set.contains(name))
                || flags.is_some_and(|set| set.contains(name))))
        .then_some(1);
    }
    let chars: Vec<char> = option.chars().collect();
    for at in 1..chars.len() {
        let letter = format!("-{}", chars[at]);
        if values.is_some_and(|set| set.contains(&letter)) {
            return Some(if at + 1 < chars.len() { 1 } else { 2 });
        }
        if !flags.is_some_and(|set| set.contains(&letter)) {
            return None;
        }
    }
    Some(1)
}

/// A simple command's words, past wrappers and `VAR=value`.
pub(crate) fn words(segment: &str, strict: bool) -> Vec<String> {
    let mut tokens: Vec<String> = segment
        .split(js_space)
        .filter(|t| !t.is_empty())
        .map(str::to_owned)
        .collect();
    let mut wrapper: Option<String> = None;
    let mut operands = 0usize;
    while !tokens.is_empty() {
        let token = tokens[0].clone();
        if is_wrapper(&token) {
            let name = base(&token).to_owned();
            operands = leading_operands(&name);
            wrapper = Some(name);
            tokens.remove(0);
        } else if is_assignment_word(&token) {
            tokens.remove(0);
        } else if token.starts_with('-') && tokens.len() > 1 {
            let width = wrapper
                .as_deref()
                .map_or(Some(1), |w| option_width(w, &token));
            if width.is_none() && strict {
                break;
            }
            let take = width.unwrap_or(1).min(tokens.len());
            tokens.drain(0..take);
        } else if operands > 0 && tokens.len() > 1 {
            operands -= 1;
            tokens.remove(0);
        } else {
            break;
        }
    }
    tokens
}

/// Whether `env`'s split-string option is at `at`: `-S x`, `-Sx`, a cluster ending in it (`-iS x`), `--split-string x`,
/// `--split-string=x` or a prefix of that name.
fn is_env_split(literals: &[Option<String>], at: usize) -> bool {
    let token = literals[at].clone().unwrap_or_default();
    if token.starts_with("--") {
        let name = token.split('=').next().unwrap_or("");
        return name.len() >= 4 && "--split-string".starts_with(name);
    }
    // `^-[^uC-]*S`
    let Some(rest) = token.strip_prefix('-') else {
        return false;
    };
    for c in rest.chars() {
        if c == 'S' {
            return true;
        }
        if matches!(c, 'u' | 'C' | '-') {
            return false;
        }
    }
    false
}

/// What `env -S`/`--split-string` was given: the string env splits into a command and arguments (`None` when
/// unresolved), and the index after it.
pub(crate) struct EnvSplit {
    pub(crate) value: Option<String>,
    pub(crate) end: usize,
}

/// `env`'s split-string option at `at` (`is_env_split`), with its value.
fn env_split(literals: &[Option<String>], at: usize) -> Option<EnvSplit> {
    if !is_env_split(literals, at) {
        return None;
    }
    let token = literals[at].clone().unwrap_or_default();
    let next = || EnvSplit {
        value: literals.get(at + 1).cloned().flatten(),
        end: at + 2,
    };
    if token.starts_with("--") {
        return Some(match token.split_once('=') {
            Some((_, value)) => EnvSplit {
                value: Some(value.to_owned()),
                end: at + 1,
            },
            None => next(),
        });
    }
    let cluster = token.find('S').map_or(token.len(), |at| at + 1);
    Some(if token.len() > cluster {
        EnvSplit {
            value: Some(token[cluster..].to_owned()),
            end: at + 1,
        }
    } else {
        next()
    })
}

/// The `env -S` string a wrapper line runs as its command, when `wrapped_command` stopped there.
pub(crate) fn split_string(literals: &[Option<String>], start: usize) -> Option<EnvSplit> {
    let mut at = start;
    let mut wrapper: Option<String> = None;
    let mut operands = 0usize;
    while at < literals.len() {
        let token = literals[at].clone()?;
        if wrapper.as_deref() == Some("env")
            && token.starts_with('-')
            && let Some(split) = env_split(literals, at)
        {
            return Some(split);
        }
        if is_wrapper(&token) {
            let name = base(&token).to_owned();
            operands = leading_operands(&name);
            if name == "command"
                && matches!(
                    literals.get(at + 1).and_then(|w| w.as_deref()),
                    Some("-v" | "-V")
                )
            {
                return None;
            }
            wrapper = Some(name);
            at += 1;
        } else if wrapper.is_none() {
            return None;
        } else if is_assignment_word(&token) {
            at += 1;
        } else if token.starts_with('-') && at + 1 < literals.len() {
            at += option_width(wrapper.as_deref().unwrap_or(""), &token)?;
        } else if operands > 0 && at + 1 < literals.len() {
            operands -= 1;
            at += 1;
        } else {
            return None;
        }
    }
    None
}

/// The index of the command a wrapper line really runs; `None` when an unresolved word stands where the command should
/// be, or `env -S` splits a string into it; `literals.len()` when nothing follows.
pub(crate) fn wrapped_command(literals: &[Option<String>], start: usize) -> Option<usize> {
    let mut at = start;
    let mut wrapper: Option<String> = None;
    let mut operands = 0usize;
    while at < literals.len() {
        let Some(token) = literals[at].clone() else {
            return if wrapper.is_none() { Some(at) } else { None };
        };
        if wrapper.as_deref() == Some("env") && token.starts_with('-') && is_env_split(literals, at)
        {
            return None;
        }
        if is_wrapper(&token) {
            let name = base(&token).to_owned();
            operands = leading_operands(&name);
            let is_command = name == "command";
            wrapper = Some(name);
            if is_command
                && matches!(
                    literals.get(at + 1).and_then(|w| w.as_deref()),
                    Some("-v" | "-V")
                )
            {
                return Some(at);
            }
            at += 1;
        } else if wrapper.is_none() {
            break;
        } else if is_assignment_word(&token) {
            at += 1;
        } else if token.starts_with('-') && at + 1 < literals.len() {
            let width = option_width(wrapper.as_deref().unwrap_or(""), &token)?;
            at += width;
        } else if operands > 0 && at + 1 < literals.len() {
            operands -= 1;
            at += 1;
        } else {
            break;
        }
    }
    if wrapper.is_some()
        && literals
            .get(at)
            .and_then(|w| w.as_deref())
            .is_some_and(|w| w.chars().any(js_space))
    {
        return None;
    }
    Some(at)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lits(words: &[&str]) -> Vec<Option<String>> {
        words.iter().map(|w| Some((*w).to_owned())).collect()
    }

    #[test]
    fn walks_past_wrappers_and_their_options() {
        assert_eq!(
            wrapped_command(&lits(&["sudo", "-u", "root", "rm", "x"]), 0),
            Some(3)
        );
        assert_eq!(wrapped_command(&lits(&["timeout", "5", "rm"]), 0), Some(2));
        assert_eq!(wrapped_command(&lits(&["env", "-S", "rm x"]), 0), None);
        assert_eq!(wrapped_command(&lits(&["cat", "a"]), 0), Some(0));
        let mut with_unknown = lits(&["env"]);
        with_unknown.push(None);
        assert_eq!(wrapped_command(&with_unknown, 0), None);
    }

    #[test]
    fn deeply_nested_quoted_substitutions_do_not_overflow_a_small_stack() {
        let n = 20_000;
        let command = format!("echo {}ls{}", "\"$(".repeat(n), "\")".repeat(n));
        let done = std::thread::Builder::new()
            .stack_size(512 * 1024)
            .spawn(move || {
                let mut bodies = Vec::new();
                mask(&command, &mut bodies).contains('>')
            })
            .unwrap()
            .join();
        assert_eq!(done.ok(), Some(true));
    }

    #[test]
    fn masks_quotes_so_a_quoted_operator_splits_nothing() {
        let mut bodies = Vec::new();
        let masked = mask("echo 'a; b' | cat", &mut bodies);
        let parts = split_separators(&masked);
        assert_eq!(parts.len(), 3);
        assert_eq!(unhide(&parts[0]).trim(), "echo a; b");
    }
}
