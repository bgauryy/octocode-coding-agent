//! Context detection: which list the text before the cursor asks for.

use super::*;

// ---------------------------------------------------------------------------------------------------------------
// Context detection (a port of `CombinedAutocompleteProvider.getSuggestions`)
// ---------------------------------------------------------------------------------------------------------------

/// Which requests the text may answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Mode {
    /// A trigger was typed: `@`, a leading `/`, a skill `/`, or letters inside those tokens.
    Natural,
    /// The list is open: it re-evaluates on every change, plain paths included.
    Open,
    /// Tab: a file list, never commands or skills.
    Force,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Context {
    At(String),
    CommandName(String),
    Argument { command: String, text: String },
    Skill(String),
    Path(String),
}

const WRAPPERS: [(char, char); 5] = [('(', ')'), ('[', ']'), ('{', '}'), ('<', '>'), ('`', '`')];

pub(super) fn is_delimiter(ch: char) -> bool {
    matches!(ch, ' ' | '\t' | '\n' | '\r' | '"' | '\'' | '=' | ',' | ';') || files::is_separator(ch)
}

/// Byte index just after the last delimiter, or 0.
fn token_start(text: &str) -> usize {
    text.char_indices()
        .rev()
        .find(|(_, ch)| is_delimiter(*ch))
        .map_or(0, |(at, ch)| at + ch.len_utf8())
}

/// `"(~/Dev"` as `"~/Dev"`; a wrapper stays when the token also holds its closer (`app/[slug]/pa`).
fn strip_wrappers(token: &str) -> &str {
    let mut rest = token;
    while let Some(first) = rest.chars().next() {
        let Some((_, closer)) = WRAPPERS.iter().find(|(open, _)| *open == first) else {
            break;
        };
        if rest[first.len_utf8()..].contains(*closer) {
            break;
        }
        rest = &rest[first.len_utf8()..];
    }
    rest
}

fn unclosed_quote(text: &str) -> Option<usize> {
    let mut open = None;
    for (at, ch) in text.char_indices() {
        if ch == '"' {
            open = if open.is_some() { None } else { Some(at) };
        }
    }
    open
}

fn ends_at_boundary(text: &str) -> bool {
    text.chars()
        .next_back()
        .is_none_or(|ch| matches!(ch, ',' | ';') || files::is_separator(ch))
}

fn is_token_start(text: &str, index: usize) -> bool {
    let mut start = index;
    while let Some(prev) = text[..start].chars().next_back() {
        if WRAPPERS.iter().any(|(open, _)| *open == prev) {
            start -= prev.len_utf8();
        } else {
            break;
        }
    }
    text[..start].chars().next_back().is_none_or(is_delimiter)
}

pub(super) fn quoted_prefix(text: &str) -> Option<&str> {
    let quote = unclosed_quote(text)?;
    if quote > 0 && text[..quote].ends_with('@') {
        return is_token_start(text, quote - 1).then(|| &text[quote - 1..]);
    }
    is_token_start(text, quote).then(|| &text[quote..])
}

fn at_prefix(before: &str) -> Option<String> {
    if let Some(quoted) = quoted_prefix(before)
        && quoted.starts_with("@\"")
    {
        return Some(quoted.to_string());
    }
    let token = strip_wrappers(&before[token_start(before)..]);
    token.starts_with('@').then(|| token.to_string())
}

fn path_prefix(before: &str, force: bool) -> Option<String> {
    if let Some(quoted) = quoted_prefix(before) {
        return Some(quoted.to_string());
    }
    let token = strip_wrappers(&before[token_start(before)..]);
    if force
        || token.contains('/')
        || token.starts_with('.')
        || token.starts_with("~/")
        || (token.is_empty() && !before.is_empty() && ends_at_boundary(before))
    {
        return Some(token.to_string());
    }
    None
}

/// `(?:^|\s)\/[^\s/]*$`: the text ends in a `/name` token that starts the text or follows whitespace.
pub(super) fn ends_in_slash_token(before: &str) -> Option<&str> {
    let start = before
        .char_indices()
        .rev()
        .find(|(_, ch)| ch.is_whitespace())
        .map_or(0, |(at, ch)| at + ch.len_utf8());
    let word = &before[start..];
    (word.starts_with('/') && !word[1..].contains('/')).then_some(word)
}

/// Typing `@` opens a list only at a token start (`buildTriggerPattern`: the start or a separator, then opening
/// wrappers); `x=@a` or `"@a` lists only after Tab.
fn at_trigger_start(before: &str, prefix: &str) -> bool {
    let Some(head) = before.strip_suffix(prefix) else {
        return false;
    };
    ends_at_boundary(head.trim_end_matches(|ch| WRAPPERS.iter().any(|(open, _)| *open == ch)))
}

/// The list `before` (the line up to the cursor) asks for. `getSuggestions` has no line check: a `/name` at the start
/// of any line lists commands (Enter then only inserts it). Typing opens argument rows only on the first line
/// (`isInSlashCommandContext`); an open list follows on any line. In a `shell` draft a `/` is only ever a path.
pub(super) fn detect(
    before: &str,
    first_line: bool,
    mode: Mode,
    commands: &[CommandEntry],
    has_models: bool,
    shell: bool,
) -> Option<Context> {
    if let Some(prefix) = at_prefix(before) {
        if mode == Mode::Natural && !at_trigger_start(before, &prefix) {
            return None;
        }
        return Some(Context::At(prefix));
    }
    if mode != Mode::Force && !shell {
        let command_text = before.trim_start();
        if let Some(rest) = command_text.strip_prefix('/') {
            match rest.find(|ch: char| ch.is_whitespace() || ch == '/') {
                None => return Some(Context::CommandName(command_text.to_string())),
                Some(end) => {
                    let boundary = rest[end..].chars().next();
                    if boundary.is_some_and(char::is_whitespace) {
                        if mode == Mode::Natural && !first_line {
                            return None;
                        }
                        let name = &rest[..end];
                        let ws_bytes: usize = rest[end..]
                            .chars()
                            .take_while(|ch| ch.is_whitespace())
                            .map(char::len_utf8)
                            .sum();
                        let text = &rest[end + ws_bytes..];
                        if name == "model" && has_models {
                            return Some(Context::Argument {
                                command: "model".to_string(),
                                text: text.to_string(),
                            });
                        }
                        if name == "help" {
                            return (!text.chars().any(char::is_whitespace)).then(|| {
                                Context::Argument {
                                    command: "help".to_string(),
                                    text: text.to_string(),
                                }
                            });
                        }
                        let command = find_command(commands, name)?;
                        let wants_path = command.argument_kind.as_deref() == Some("path");
                        if wants_path
                            || !command.argument_values.is_empty()
                            || command.name == "help"
                        {
                            return Some(Context::Argument {
                                command: command.name.clone(),
                                text: text.to_string(),
                            });
                        }
                        return None;
                    }
                }
            }
        }
        if let Some(word) = ends_in_slash_token(before) {
            return Some(Context::Skill(word.to_string()));
        }
    }
    if mode == Mode::Natural {
        return None;
    }
    path_prefix(before, mode == Mode::Force).map(Context::Path)
}
