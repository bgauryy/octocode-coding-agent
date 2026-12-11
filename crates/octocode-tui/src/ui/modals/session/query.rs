//! The search syntax (`re:<regex>`, `"exact phrase"`, fuzzy tokens) and its matching.

use super::*;

fn normalize(text: &str) -> String {
    text.to_lowercase()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// A parsed search box (`parseSearchQuery`).
pub(super) enum Query {
    Regex(syntect::parsing::Regex),
    /// `(phrase, value)`: a quoted phrase must occur, a bare token must fuzzy-match.
    Tokens(Vec<(bool, String)>),
}

pub(super) fn parse_query(query: &str) -> Result<Query, String> {
    let trimmed = query.trim();
    if let Some(pattern) = trimmed.strip_prefix("re:") {
        let pattern = pattern.trim();
        if pattern.is_empty() {
            return Err("Empty regex".to_string());
        }
        let source = format!("(?i){pattern}");
        if let Some(error) = syntect::parsing::Regex::try_compile(&source) {
            return Err(plain(&error.to_string()));
        }
        return Ok(Query::Regex(syntect::parsing::Regex::new(source)));
    }
    let mut tokens: Vec<(bool, String)> = Vec::new();
    let mut buffer = String::new();
    let mut in_quote = false;
    let flush = |buffer: &mut String, tokens: &mut Vec<(bool, String)>, phrase: bool| {
        let value = buffer.trim().to_string();
        buffer.clear();
        if !value.is_empty() {
            tokens.push((phrase, value));
        }
    };
    for ch in trimmed.chars() {
        if ch == '"' {
            flush(&mut buffer, &mut tokens, in_quote);
            in_quote = !in_quote;
            continue;
        }
        if !in_quote && ch.is_whitespace() {
            flush(&mut buffer, &mut tokens, false);
            continue;
        }
        buffer.push(ch);
    }
    // An unclosed quote falls back to plain whitespace tokens.
    if in_quote {
        return Ok(Query::Tokens(
            trimmed
                .split_whitespace()
                .map(|token| (false, token.to_string()))
                .collect(),
        ));
    }
    flush(&mut buffer, &mut tokens, false);
    Ok(Query::Tokens(tokens))
}

/// Whether `info` matches, with its score (lower is better; `matchSession`).
pub(super) fn match_session(info: &SessionInfo, query: &Query) -> Option<f64> {
    let text = search_text(info);
    match query {
        Query::Regex(regex) => {
            let mut region = syntect::parsing::Region::new();
            regex
                .search(&text, 0, text.len(), Some(&mut region))
                .then(|| region.pos(0).map_or(0.0, |(start, _)| start as f64 * 0.1))
        }
        Query::Tokens(tokens) => {
            let mut total = 0.0;
            let mut normalized: Option<String> = None;
            for (phrase, value) in tokens {
                if *phrase {
                    let haystack = normalized.get_or_insert_with(|| normalize(&text));
                    let needle = normalize(value);
                    if needle.is_empty() {
                        continue;
                    }
                    total += haystack.find(&needle)? as f64 * 0.1;
                } else {
                    let hit = fuzzy::fuzzy_match(value, &text);
                    if !hit.matches {
                        return None;
                    }
                    total += hit.score;
                }
            }
            Some(total)
        }
    }
}
