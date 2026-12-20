//! The skill-word hint: while the cursor is on or right after a word that points to a loaded skill, the prompt's
//! bottom rule reads `word → skill`.
//!
//! The vocabulary is closed: each part of a skill's name and its declared triggers (the `triggers`
//! of a skill row in `host.commands`); descriptions are never read.

use std::ops::Range;

use crate::protocol::{CommandEntry, CommandSource};

/// Name parts too generic to steer a skill: they would colour ordinary prose.
const GENERIC: [&str; 11] = [
    "octocode", "skill", "skills", "code", "local", "agentic", "clean", "test", "plan", "doc",
    "docs",
];

/// The shared root of a word's inflections.
fn stem(word: &str) -> String {
    let chars: Vec<char> = word.chars().collect();
    let len = chars.len();
    let ends = |suffix: &str| word.ends_with(suffix);
    let mut out: String = if len > 4 && ends("ies") {
        format!("{}y", chars[..len - 3].iter().collect::<String>())
    } else if len > 5 && ends("ing") {
        chars[..len - 3].iter().collect()
    } else if len > 4 && (ends("ed") || ends("es")) {
        chars[..len - 2].iter().collect()
    } else if len > 3 && ends("s") && !ends("ss") {
        chars[..len - 1].iter().collect()
    } else {
        word.to_string()
    };
    if out.chars().count() > 4 && out.ends_with('e') {
        out.pop();
    }
    out
}

/// Words that differ only by case, an inflection or a doubled final letter (`debugging`, `debugs`) share one key.
fn word_key(word: &str) -> String {
    let mut key = stem(&word.to_lowercase());
    let mut tail = key.chars().rev();
    if let (Some(last), Some(before)) = (tail.next(), tail.next())
        && last == before
        && !"aeiou".contains(last)
        && !last.is_ascii_digit()
    {
        key.pop();
    }
    key
}

fn plain_word(text: &str) -> bool {
    !text.is_empty() && text.chars().all(char::is_alphanumeric)
}

/// A skill row's name: `skill:name` and `skill:name:2` (a duplicate) are `name`.
fn skill_name(command: &CommandEntry) -> &str {
    let name = command.name.strip_prefix("skill:").unwrap_or(&command.name);
    match name.rsplit_once(':') {
        Some((head, tail)) if !tail.is_empty() && tail.bytes().all(|b| b.is_ascii_digit()) => head,
        _ => name,
    }
}

fn skills(commands: &[CommandEntry]) -> impl Iterator<Item = &CommandEntry> {
    commands
        .iter()
        .filter(|command| command.source == CommandSource::Skill)
}

/// The skills a typed word points to, in the order of the commands.
fn skills_for(word: &str, commands: &[CommandEntry]) -> Vec<String> {
    let key = word_key(word);
    let mut found: Vec<String> = Vec::new();
    for command in skills(commands) {
        let name = skill_name(command);
        let parts = name
            .split(['-', '_', ':'])
            .filter(|part| !part.is_empty())
            .filter(|part| {
                part.chars().count() >= 3 && !GENERIC.contains(&part.to_lowercase().as_str())
            });
        let triggers = command
            .triggers
            .iter()
            .map(String::as_str)
            .filter(|trigger| plain_word(trigger));
        if parts
            .chain(triggers)
            .any(|candidate| word_key(candidate) == key)
            && !found.iter().any(|known| known == name)
        {
            found.push(name.to_string());
        }
    }
    found
}

fn opens(ch: char) -> bool {
    matches!(ch, '(' | '"' | '\'' | '[' | '{' | '<')
}

fn closes(ch: char) -> bool {
    matches!(
        ch,
        ')' | '"' | '\'' | ']' | '}' | '>' | '.' | ',' | ';' | ':' | '!' | '?'
    )
}

/// A `$name` or `/name` of a loaded skill: `name` (`EXPLICIT`, `[\w:-]+`: ASCII word characters).
fn explicit(core: &str) -> Option<&str> {
    let name = core.strip_prefix(['$', '/'])?;
    let valid = !name.is_empty()
        && name
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | ':' | '-'));
    valid.then_some(name)
}

fn word_skills(word: &str, commands: &[CommandEntry]) -> Vec<String> {
    if let Some(name) = explicit(word) {
        if skills(commands).any(|command| skill_name(command) == name) {
            vec![name.to_string()]
        } else {
            Vec::new()
        }
    } else if plain_word(word) {
        skills_for(word, commands)
    } else {
        Vec::new()
    }
}

/// Byte ranges in `line` of every skill word (for inline `Token::Accent` highlighting).
/// Words inside backtick code spans, paths, URLs, file names and identifiers are skipped.
pub fn word_ranges(line: &str, commands: &[CommandEntry]) -> Vec<Range<usize>> {
    let mut out = Vec::new();
    if !line.chars().any(|ch| ch.is_alphanumeric() || ch == '_')
        || skills(commands).next().is_none()
    {
        return out;
    }
    let chars: Vec<(usize, char)> = line.char_indices().collect();
    let mut in_code = false;
    let mut at = 0;
    while at < chars.len() {
        if chars[at].1.is_whitespace() {
            at += 1;
            continue;
        }
        let begin = at;
        while at < chars.len() && !chars[at].1.is_whitespace() {
            at += 1;
        }
        let raw = &chars[begin..at];
        let ticks = raw.iter().filter(|(_, ch)| *ch == '`').count();
        let was_in_code = in_code;
        if ticks % 2 == 1 {
            in_code = !in_code;
        }
        if was_in_code || ticks > 0 {
            continue;
        }
        let lead = raw.iter().take_while(|(_, ch)| opens(*ch)).count();
        let trail = raw[lead..]
            .iter()
            .rev()
            .take_while(|(_, ch)| closes(*ch))
            .count();
        let core = &raw[lead..raw.len() - trail];
        if core.is_empty() {
            continue;
        }
        let start = core[0].0;
        let last = core[core.len() - 1];
        let end = last.0 + last.1.len_utf8();
        let word = &line[start..end];
        if !word_skills(word, commands).is_empty() {
            out.push(start..end);
        }
    }
    out
}

/// `word → skill, skill` while `column` (a character index into `line`) is on or right after a skill word of `line`.
/// Words in backticks, paths, URLs, file names and identifiers (anything joined to other characters) are skipped.
/// Words are whitespace-separated, so at most one covers `column`: only that one is looked up (the editor asks on
/// every frame, and a long pasted line holds thousands of words).
pub fn hint_at(line: &str, column: usize, commands: &[CommandEntry]) -> Option<String> {
    if !line.chars().any(|ch| ch.is_alphanumeric() || ch == '_')
        || skills(commands).next().is_none()
    {
        return None;
    }
    let chars: Vec<char> = line.chars().collect();
    let mut in_code = false;
    let mut at = 0;
    while at < chars.len() {
        if chars[at].is_whitespace() {
            at += 1;
            continue;
        }
        let begin = at;
        while at < chars.len() && !chars[at].is_whitespace() {
            at += 1;
        }
        let raw = &chars[begin..at];
        let ticks = raw.iter().filter(|ch| **ch == '`').count();
        let was_in_code = in_code;
        if ticks % 2 == 1 {
            in_code = !in_code;
        }
        if was_in_code || ticks > 0 {
            continue;
        }
        let lead = raw.iter().take_while(|ch| opens(**ch)).count();
        let trail = raw[lead..]
            .iter()
            .rev()
            .take_while(|ch| closes(**ch))
            .count();
        let core = &raw[lead..raw.len() - trail];
        if core.is_empty() {
            continue;
        }
        let (start, end) = (begin + lead, begin + lead + core.len());
        if column < start {
            // Past the cursor: no later word covers it.
            return None;
        }
        if column > end {
            continue;
        }
        let word: String = core.iter().collect();
        let skills_found = word_skills(&word, commands);
        if skills_found.is_empty() {
            return None;
        }
        return Some(format!(
            "{word} {} {}",
            crate::theme::glyphs::set().arrow_right,
            skills_found.join(", ")
        ));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn skill(name: &str, triggers: &[&str]) -> CommandEntry {
        CommandEntry {
            name: name.to_string(),
            source: CommandSource::Skill,
            triggers: triggers.iter().map(ToString::to_string).collect(),
            ..CommandEntry::default()
        }
    }

    fn catalog() -> Vec<CommandEntry> {
        vec![
            skill("octocode-debugging", &["crash", "fix bug"]),
            skill("octocode-research", &["investigate"]),
            CommandEntry {
                name: "compact".to_string(),
                ..CommandEntry::default()
            },
        ]
    }

    #[test]
    fn a_word_on_or_right_after_the_cursor_names_its_skills() {
        let commands = catalog();
        let line = "please debug this crash now";
        assert_eq!(
            hint_at(line, 8, &commands).as_deref(),
            Some("debug → octocode-debugging")
        );
        // Right after the word still counts; one column past it does not.
        assert_eq!(
            hint_at(line, 12, &commands).as_deref(),
            Some("debug → octocode-debugging")
        );
        assert_eq!(hint_at(line, 13, &commands), None);
        // Inflections share a stem; a trigger works like a name part; a shared word names every owner.
        assert_eq!(
            hint_at("debugging", 3, &commands).as_deref(),
            Some("debugging → octocode-debugging")
        );
        assert_eq!(
            hint_at("a crash", 4, &commands).as_deref(),
            Some("crash → octocode-debugging")
        );
        assert_eq!(hint_at("octocode", 2, &commands), None);
        let shared = vec![
            skill("alpha-triage", &["crash"]),
            skill("beta-triage", &["crash"]),
        ];
        assert_eq!(
            hint_at("triage", 2, &shared).as_deref(),
            Some("triage → alpha-triage, beta-triage")
        );
    }

    #[test]
    fn word_ranges_locates_inline_skill_words_and_skips_code_and_generic_words() {
        let commands = catalog();
        let line = "octocode debug `debug` ($octocode-research)";
        let ranges = word_ranges(line, &commands);
        let words: Vec<&str> = ranges.into_iter().map(|r| &line[r]).collect();
        assert_eq!(words, vec!["debug", "$octocode-research"]);
    }

    #[test]
    fn explicit_names_need_a_loaded_skill_and_code_is_left_alone() {
        let commands = catalog();
        assert_eq!(
            hint_at("run $octocode-research.", 6, &commands).as_deref(),
            Some("$octocode-research → octocode-research")
        );
        assert_eq!(hint_at("run $nothing", 6, &commands), None);
        assert_eq!(hint_at("use `debug` here", 6, &commands), None);
        assert_eq!(hint_at("see src/debug.rs", 8, &commands), None);
        assert_eq!(
            hint_at("(debug)", 3, &commands).as_deref(),
            Some("debug → octocode-debugging")
        );
        // Generic name parts and non-skill commands steer nothing.
        assert_eq!(hint_at("compact test", 2, &commands), None);
        assert_eq!(hint_at("debug", 2, &[]), None);
        // `$name` takes ASCII word characters only, as `EXPLICIT` does.
        let accented = vec![skill("débug", &[])];
        assert_eq!(hint_at("$débug", 2, &accented), None);
    }

    #[test]
    fn only_the_word_under_the_cursor_counts_after_a_code_span() {
        let commands = catalog();
        // A code span opened before the cursor still hides the words inside it.
        let line = "see `a debug b` then debug";
        assert_eq!(hint_at(line, 8, &commands), None);
        assert_eq!(
            hint_at(line, 26, &commands).as_deref(),
            Some("debug → octocode-debugging")
        );
        // A word with no skill under the cursor gives nothing, though a later word has one.
        assert_eq!(hint_at("hello debug", 2, &commands), None);
        // A long line: the word at the cursor is found among thousands.
        let long = format!("{} debug", "word ".repeat(5_000));
        let column = long.chars().count();
        assert_eq!(
            hint_at(&long, column, &commands).as_deref(),
            Some("debug → octocode-debugging")
        );
    }
}
