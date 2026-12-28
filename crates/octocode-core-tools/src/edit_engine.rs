//! The file tool's edit engine: where each `oldText` sits in the file (exact, quote-only, or after normalization), the
//! refusals with their hints, the new text, and the write-back into the file's own line endings.
//!
//! Text is handled as UTF-16 code units, as the TypeScript host holds it, so every offset and length the engine reports
//! is the one the host's display diff and checkpoints use.

use icu_normalizer::ComposingNormalizerBorrowed;
use octocode_core_policy::file_guard::js_json_string;
use unicode_segmentation::UnicodeSegmentation;

const LF: u16 = b'\n' as u16;
const CR: u16 = b'\r' as u16;
const TAB: u16 = b'\t' as u16;

/// One edit: replace `old_text` (once, or every match with `replace_all`) by `new_text`.
#[derive(Clone, Debug)]
pub struct Edit {
    pub old_text: Vec<u16>,
    pub new_text: Vec<u16>,
    pub replace_all: bool,
}

/// A matched span of the LF-normalized content and its replacement, in UTF-16 units.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Replacement {
    pub edit_index: usize,
    pub match_index: usize,
    pub match_length: usize,
    pub new_text: Vec<u16>,
}

/// The edits applied: the content after, and the replacements that produced it.
#[derive(Clone, Debug)]
pub struct Applied {
    pub new_content: Vec<u16>,
    pub replacements: Vec<Replacement>,
}

fn units(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

fn text(units: &[u16]) -> String {
    String::from_utf16_lossy(units)
}

/// JavaScript's `\s` (and what `String.prototype.trim` removes) for one UTF-16 unit.
fn is_js_space(unit: u16) -> bool {
    matches!(
        unit,
        0x09..=0x0d
            | 0x20
            | 0xa0
            | 0x1680
            | 0x2000..=0x200a
            | 0x2028
            | 0x2029
            | 0x202f
            | 0x205f
            | 0x3000
            | 0xfeff
    )
}

fn js_trim(line: &[u16]) -> &[u16] {
    let start = line
        .iter()
        .position(|u| !is_js_space(*u))
        .unwrap_or(line.len());
    let end = line
        .iter()
        .rposition(|u| !is_js_space(*u))
        .map_or(start, |i| i + 1);
    &line[start..end.max(start)]
}

/// `haystack.indexOf(needle, from)`.
fn index_of(haystack: &[u16], needle: &[u16], from: usize) -> Option<usize> {
    if needle.is_empty() {
        return Some(from.min(haystack.len()));
    }
    let rest = haystack.get(from..)?;
    if needle.len() > rest.len() {
        return None;
    }
    // Short patterns benefit from a direct comparison. Long repeated prefixes
    // otherwise re-scan almost the entire needle at each candidate position.
    if needle.len() < 32 || rest.len() - needle.len() < 32 {
        return rest
            .windows(needle.len())
            .position(|window| window == needle)
            .map(|i| from + i);
    }
    // Knuth-Morris-Pratt on UTF-16 units keeps the host's offsets intact.
    let mut prefix = vec![0; needle.len()];
    let mut matched = 0;
    for i in 1..needle.len() {
        while matched > 0 && needle[i] != needle[matched] {
            matched = prefix[matched - 1];
        }
        if needle[i] == needle[matched] {
            matched += 1;
        }
        prefix[i] = matched;
    }
    matched = 0;
    for (i, &unit) in rest.iter().enumerate() {
        while matched > 0 && unit != needle[matched] {
            matched = prefix[matched - 1];
        }
        if unit == needle[matched] {
            matched += 1;
        }
        if matched == needle.len() {
            return Some(from + i + 1 - matched);
        }
    }
    None
}

fn includes(haystack: &[u16], needle: &[u16]) -> bool {
    index_of(haystack, needle, 0).is_some()
}

fn split(text: &[u16], at: u16) -> Vec<&[u16]> {
    text.split(|u| *u == at).collect()
}

fn join(parts: &[Vec<u16>], with: u16) -> Vec<u16> {
    let mut out = Vec::new();
    for (index, part) in parts.iter().enumerate() {
        if index > 0 {
            out.push(with);
        }
        out.extend_from_slice(part);
    }
    out
}

/// `\r\n`, then a lone `\r`, become `\n`.
#[must_use]
pub fn normalize_to_lf(text: &[u16]) -> Vec<u16> {
    let mut out = Vec::with_capacity(text.len());
    let mut index = 0;
    while index < text.len() {
        let unit = text[index];
        if unit == CR {
            out.push(LF);
            if text.get(index + 1) == Some(&LF) {
                index += 1;
            }
        } else {
            out.push(unit);
        }
        index += 1;
    }
    out
}

fn fold_quote(unit: u16) -> u16 {
    match unit {
        0x2018..=0x201b => u16::from(b'\''),
        0x201c..=0x201f => u16::from(b'"'),
        other => other,
    }
}

fn normalize_quotes(text: &[u16]) -> Vec<u16> {
    text.iter().copied().map(fold_quote).collect()
}

/// All non-overlapping matches in LF-normalized text; exact spelling wins over the quote-only fallback.
#[must_use]
pub fn find_all_occurrences(content: &[u16], old_text: &[u16]) -> Vec<usize> {
    if old_text.is_empty() {
        return Vec::new();
    }
    let matches = occurrences(content, old_text);
    if !matches.is_empty()
        || !old_text
            .iter()
            .any(|&unit| matches!(fold_quote(unit), 34 | 39))
    {
        return matches;
    }
    occurrences(&normalize_quotes(content), &normalize_quotes(old_text))
}

fn occurrences(haystack: &[u16], needle: &[u16]) -> Vec<usize> {
    let mut matches = Vec::new();
    let mut from = 0;
    while let Some(index) = index_of(haystack, needle, from) {
        matches.push(index);
        from = index + needle.len();
    }
    matches
}

/// Per-character folds after NFKC: smart quotes, Unicode dashes and special spaces become ASCII.
fn fold_character(unit: u16) -> u16 {
    match unit {
        0x2018..=0x201b => u16::from(b'\''),
        0x201c..=0x201f => u16::from(b'"'),
        0x2010..=0x2015 | 0x2212 => u16::from(b'-'),
        0xa0 | 0x2002..=0x200a | 0x202f | 0x205f | 0x3000 => u16::from(b' '),
        other => other,
    }
}

struct Normalized {
    text: Vec<u16>,
    starts: Vec<usize>,
    ends: Vec<usize>,
}

/// `text` normalized for matching (NFKC, folds, no trailing whitespace per line), with each output unit's source span.
fn normalize_with_map(source: &[u16]) -> Normalized {
    let nfkc = ComposingNormalizerBorrowed::new_nfkc();
    let mut out = Normalized {
        text: Vec::new(),
        starts: Vec::new(),
        ends: Vec::new(),
    };
    let mut line_start = 0;
    let end_line = |out: &mut Normalized, line_start: usize| {
        while out.text.len() > line_start && out.text.last().is_some_and(|u| is_js_space(*u)) {
            out.text.pop();
            out.starts.pop();
            out.ends.pop();
        }
    };
    let decoded = text(source);
    let mut index = 0;
    for segment in decoded.graphemes(true) {
        let length = segment.encode_utf16().count();
        if segment == "\n" {
            end_line(&mut out, line_start);
            out.text.push(LF);
            out.starts.push(index);
            out.ends.push(index + 1);
            line_start = out.text.len();
        } else {
            for unit in nfkc.normalize(segment).encode_utf16() {
                out.text.push(fold_character(unit));
                out.starts.push(index);
                out.ends.push(index + length);
            }
        }
        index += length;
    }
    end_line(&mut out, line_start);
    out
}

#[cfg(test)]
thread_local! {
    static NORMALIZED_CONTENTS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// How many times this thread normalized a file's content for fuzzy matching.
#[cfg(test)]
fn normalized_contents() -> usize {
    NORMALIZED_CONTENTS.with(std::cell::Cell::get)
}

fn normalize_content(content: &[u16]) -> Normalized {
    #[cfg(test)]
    NORMALIZED_CONTENTS.with(|count| count.set(count.get() + 1));
    normalize_with_map(content)
}

struct Found {
    index: usize,
    match_length: usize,
    occurrences: usize,
    /// Offsets in `content` of the first `SHOWN_MATCHES` matches.
    starts: Vec<usize>,
}

/// Every non-overlapping match from `first` on: how many, and where the first `SHOWN_MATCHES` start.
fn count_from(haystack: &[u16], needle: &[u16], first: usize) -> (usize, Vec<usize>) {
    let mut starts = vec![first];
    let mut count = 1;
    let mut at = index_of(haystack, needle, first + needle.len());
    while let Some(found) = at {
        count += 1;
        if starts.len() < SHOWN_MATCHES {
            starts.push(found);
        }
        at = index_of(haystack, needle, found + needle.len());
    }
    (count, starts)
}

/// Locate `old_text`: spelled exactly, else equal after normalization, mapped back to offsets of `content`.
/// `normalized` holds `content`'s normalized form once a call needed it, for the later edits of the same batch.
fn find_text(
    content: &[u16],
    old_text: &[u16],
    normalized: &mut Option<Normalized>,
) -> Option<Found> {
    if let Some(exact) = index_of(content, old_text, 0) {
        let (occurrences, starts) = count_from(content, old_text, exact);
        return Some(Found {
            index: exact,
            match_length: old_text.len(),
            occurrences,
            starts,
        });
    }
    let normalized = normalized.get_or_insert_with(|| normalize_content(content));
    let needle = normalize_with_map(old_text).text;
    if needle.is_empty() {
        return None;
    }
    let at = index_of(&normalized.text, &needle, 0)?;
    let index = normalized.starts[at];
    let (occurrences, starts) = count_from(&normalized.text, &needle, at);
    Some(Found {
        index,
        match_length: normalized.ends[at + needle.len() - 1] - index,
        occurrences,
        starts: starts.iter().map(|at| normalized.starts[*at]).collect(),
    })
}

const SHOWN_UNITS: usize = 160;
const SHOWN_MATCH_UNITS: usize = 120;
const SHOWN_MATCHES: usize = 5;
const REGION_LINES: usize = 12;
const MIN_SIMILARITY: f64 = 0.6;

fn show(line: &[u16]) -> String {
    show_to(line, SHOWN_UNITS)
}

/// `line` as a JSON string, cut after `limit` UTF-16 units (never inside a surrogate pair) with an ellipsis.
fn show_to(line: &[u16], limit: usize) -> String {
    if line.len() > limit {
        let end = if (0xd800..=0xdbff).contains(&line[limit - 1])
            && line
                .get(limit)
                .is_some_and(|next| (0xdc00..=0xdfff).contains(next))
        {
            limit - 1
        } else {
            limit
        };
        let mut cut = line[..end].to_vec();
        cut.push(0x2026);
        js_json_string(&cut)
    } else {
        js_json_string(line)
    }
}

/// `line` without a read tool's line-number gutter (`/^\s*\d+\s*[\t→│|]\s?/`), when it has one.
fn strip_gutter(line: &[u16]) -> Vec<u16> {
    let mut at = line.iter().take_while(|u| is_js_space(**u)).count();
    let digits = line[at..]
        .iter()
        .take_while(|u| (0x30..=0x39).contains(*u))
        .count();
    if digits == 0 {
        return line.to_vec();
    }
    at += digits;
    let spaces = line[at..].iter().take_while(|u| is_js_space(**u)).count();
    let marker = |u: u16| matches!(u, TAB | 0x2192 | 0x2502 | 0x7c);
    // `\s*` is greedy and gives back: the marker is the last place in the run (or just after it) that is one.
    let Some(taken) = (0..=spaces)
        .rev()
        .find(|k| line.get(at + k).is_some_and(|u| marker(*u)))
    else {
        return line.to_vec();
    };
    at += taken + 1;
    if line.get(at).is_some_and(|u| is_js_space(*u)) {
        at += 1;
    }
    line[at..].to_vec()
}

fn first_difference(content: &[&[u16]], start: usize, wanted: &[Vec<u16>]) -> Option<usize> {
    (0..wanted.len())
        .find(|&offset| content.get(start + offset).copied() != Some(wanted[offset].as_slice()))
}

fn has_extra_leading_tab(content: &[u16], wanted: &[Vec<u16>]) -> bool {
    let lines: Vec<&Vec<u16>> = wanted.iter().filter(|line| !line.is_empty()).collect();
    if lines.is_empty() || !lines.iter().all(|line| line.first() == Some(&TAB)) {
        return false;
    }
    let stripped: Vec<Vec<u16>> = wanted
        .iter()
        .map(|line| {
            if line.first() == Some(&TAB) {
                line[1..].to_vec()
            } else {
                line.clone()
            }
        })
        .collect();
    let needle = join(&stripped, LF);
    index_of(content, &needle, 0)
        .is_some_and(|first| index_of(content, &needle, first + 1).is_none())
}

fn collapse_into(line: &[u16], out: &mut Vec<u16>) {
    out.clear();
    let mut in_space = false;
    for unit in js_trim(line) {
        if is_js_space(*unit) {
            if !in_space {
                out.push(u16::from(b' '));
            }
            in_space = true;
        } else {
            out.push(*unit);
            in_space = false;
        }
    }
}

fn collapse(line: &[u16]) -> Vec<u16> {
    let mut out = Vec::new();
    collapse_into(line, &mut out);
    out
}

fn bigrams_into(text: &[u16], counts: &mut std::collections::HashMap<(u16, u16), usize>) {
    counts.clear();
    for pair in text.windows(2) {
        *counts.entry((pair[0], pair[1])).or_insert(0) += 1;
    }
}

fn bigrams(text: &[u16]) -> std::collections::HashMap<(u16, u16), usize> {
    let mut counts = std::collections::HashMap::new();
    bigrams_into(text, &mut counts);
    counts
}

#[allow(clippy::cast_precision_loss)]
fn similarity(
    a: &std::collections::HashMap<(u16, u16), usize>,
    a_size: f64,
    b: &[u16],
    b_grams: &mut std::collections::HashMap<(u16, u16), usize>,
) -> f64 {
    let size = b.len() as f64 - 1.0;
    if a_size <= 0.0 || size <= 0.0 {
        return 0.0;
    }
    bigrams_into(b, b_grams);
    let shared: usize = b_grams
        .iter()
        .map(|(gram, count)| (*count).min(a.get(gram).copied().unwrap_or(0)))
        .sum();
    (2.0 * shared as f64) / (a_size + size)
}

#[allow(clippy::cast_precision_loss)]
fn nearest_region(lines: &[&[u16]], wanted: &[Vec<u16>]) -> Option<String> {
    let mut key: Option<usize> = None;
    let mut collapsed = Vec::new();
    let mut floor = 3;
    for (index, line) in wanted.iter().enumerate() {
        collapse_into(line, &mut collapsed);
        if collapsed.len() > floor {
            floor = collapsed.len();
            key = Some(index);
        }
    }
    let key = key?;
    let target = collapse(&wanted[key]);
    let grams = bigrams(&target);
    let mut scratch_grams = std::collections::HashMap::new();
    let mut best: Option<usize> = None;
    let mut best_score = MIN_SIMILARITY;
    let target_size = target.len() as f64 - 1.0;
    for (index, line) in lines.iter().enumerate() {
        collapse_into(line, &mut collapsed);
        let score = similarity(&grams, target_size, &collapsed, &mut scratch_grams);
        if score > best_score {
            best_score = score;
            best = Some(index);
        }
    }
    let best = best?;
    let from = best.saturating_sub(key);
    let to = lines.len().min(from + wanted.len().min(REGION_LINES));
    let shown: Vec<String> = lines[from..to]
        .iter()
        .enumerate()
        .map(|(offset, line)| format!("{}: {}", from + offset + 1, show(line)))
        .collect();
    Some(format!(
        " Nearest text in the file (lines {}-{to}), which oldText did not match exactly: {}. Copy oldText from it.",
        from + 1,
        shown.join(" | ")
    ))
}

/// Why `old_text` is not in `content` (both LF-normalized), shown as the file's actual text; `None` when nothing is
/// close enough to name.
#[must_use]
pub fn mismatch_hint(content: &[u16], old_text: &[u16]) -> Option<String> {
    let wanted: Vec<Vec<u16>> = split(old_text, LF)
        .into_iter()
        .map(<[u16]>::to_vec)
        .collect();
    let anchor = wanted.iter().position(|line| !js_trim(line).is_empty())?;
    if has_extra_leading_tab(content, &wanted) {
        return Some(" oldText has one extra leading tab on each line, likely the line-number separator copied from a read: send only the file's text.".to_owned());
    }
    let lines = split(content, LF);
    let stripped: Vec<Vec<u16>> = wanted.iter().map(|line| strip_gutter(line)).collect();
    for (is_stripped, candidate) in [(false, &wanted), (true, &stripped)] {
        let key = js_trim(&candidate[anchor]);
        if key.is_empty() {
            continue;
        }
        let Some(at) = lines.iter().position(|line| js_trim(line) == key) else {
            continue;
        };
        let Some(start) = at.checked_sub(anchor) else {
            continue;
        };
        let Some(offset) = first_difference(&lines, start, candidate) else {
            return is_stripped.then(|| format!(" The text matches line {} of the file once the line-number prefix of each line is removed: send only the file's text.", start + 1));
        };
        let row = start + offset;
        let actual = lines.get(row).map_or_else(
            || "missing (the file ends before it)".to_owned(),
            |line| show(line),
        );
        return Some(format!(
            " Line {} of the file is {actual}; oldText has {}.",
            row + 1,
            show(&candidate[offset])
        ));
    }
    nearest_region(&lines, &wanted)
}

fn not_found(path: &str, index: usize, total: usize, hint: Option<String>) -> String {
    let hint = hint.unwrap_or_default();
    if total == 1 {
        format!(
            "Could not find the exact text in {path}. The old text must match exactly including all whitespace and newlines.{hint}"
        )
    } else {
        format!(
            "Could not find edits[{index}] in {path}. The oldText must match exactly including all whitespace and newlines.{hint}"
        )
    }
}

/// Where each match starts: its line number, the line before it and its own line.
fn match_lines(content: &[u16], starts: &[usize]) -> Vec<String> {
    starts
        .iter()
        .map(|&start| {
            let line_start = content[..start]
                .iter()
                .rposition(|unit| *unit == LF)
                .map_or(0, |at| at + 1);
            let line_end = content[start..]
                .iter()
                .position(|unit| *unit == LF)
                .map_or(content.len(), |at| start + at);
            let number = content[..line_start]
                .iter()
                .filter(|unit| **unit == LF)
                .count()
                + 1;
            let line = show_to(&content[line_start..line_end], SHOWN_MATCH_UNITS);
            if line_start == 0 {
                return format!("line {number}: {line}");
            }
            let before_start = content[..line_start - 1]
                .iter()
                .rposition(|unit| *unit == LF)
                .map_or(0, |at| at + 1);
            let before = show_to(&content[before_start..line_start - 1], SHOWN_MATCH_UNITS);
            format!("line {number}: {before} | {line}")
        })
        .collect()
}

fn duplicate(content: &[u16], path: &str, index: usize, total: usize, found: &Found) -> String {
    let occurrences = found.occurrences;
    let more = occurrences.saturating_sub(found.starts.len());
    let more = if more == 0 {
        String::new()
    } else {
        format!(" and {more} more")
    };
    let matches = format!(
        " Matches (line before | matching line): {}{more}. To change every match send replaceAll; to change one, send line (1-based) with the sourceSha256 of your last read of this file.",
        match_lines(content, &found.starts).join("; ")
    );
    if total == 1 {
        format!(
            "Found {occurrences} occurrences of the text in {path}. The text must be unique. Please provide more context to make it unique.{matches}"
        )
    } else {
        format!(
            "Found {occurrences} occurrences of edits[{index}] in {path}. Each oldText must be unique. Please provide more context to make it unique.{matches}"
        )
    }
}

const MAX_EDITABLE_UTF16_UNITS: usize = 8 * 1024 * 1024;

/// Apply `edits` to LF-normalized `content`, all matched against the same content; the refusal text on failure.
pub fn apply_edits(content: &[u16], edits: &[Edit], path: &str) -> Result<Applied, String> {
    if content.len() > MAX_EDITABLE_UTF16_UNITS {
        return Err(format!(
            "{path} is too large to edit in memory ({} UTF-16 units; limit {MAX_EDITABLE_UTF16_UNITS}). Replace it whole with a write, or change it with a streaming tool in `bash`.",
            content.len()
        ));
    }
    if content.contains(&0) {
        return Err(format!(
            "{path} contains NUL bytes (binary content) and cannot be edited as text. Replace it whole with a write, or change it from `bash`."
        ));
    }
    let edits: Vec<Edit> = edits
        .iter()
        .map(|edit| Edit {
            old_text: normalize_to_lf(&edit.old_text),
            new_text: normalize_to_lf(&edit.new_text),
            replace_all: edit.replace_all,
        })
        .collect();
    let total = edits.len();
    if let Some(index) = edits.iter().position(|edit| edit.old_text.is_empty()) {
        return Err(if total == 1 {
            format!("oldText must not be empty in {path}.")
        } else {
            format!("edits[{index}].oldText must not be empty in {path}.")
        });
    }
    let has_all = edits.iter().any(|edit| edit.replace_all);
    let mut matched: Vec<Replacement> = Vec::new();
    let mut normalized: Option<Normalized> = None;
    for (index, edit) in edits.iter().enumerate() {
        if edit.replace_all {
            let matches = find_all_occurrences(content, &edit.old_text);
            if matches.is_empty() {
                return Err(not_found(
                    path,
                    index,
                    total,
                    mismatch_hint(content, &edit.old_text),
                ));
            }
            matched.extend(matches.into_iter().map(|match_index| Replacement {
                edit_index: index,
                match_index,
                match_length: edit.old_text.len(),
                new_text: edit.new_text.clone(),
            }));
            continue;
        }
        if has_all && !includes(content, &edit.old_text) {
            return Err(
                "Unsupported mixed all-occurrence and fuzzy edits; use separate calls".to_owned(),
            );
        }
        let Some(found) = find_text(content, &edit.old_text, &mut normalized) else {
            return Err(not_found(
                path,
                index,
                total,
                mismatch_hint(content, &edit.old_text),
            ));
        };
        if found.occurrences > 1 {
            return Err(duplicate(content, path, index, total, &found));
        }
        matched.push(Replacement {
            edit_index: index,
            match_index: found.index,
            match_length: found.match_length,
            new_text: edit.new_text.clone(),
        });
    }
    matched.sort_by_key(|replacement| replacement.match_index);
    for pair in matched.windows(2) {
        if pair[0].match_index + pair[0].match_length > pair[1].match_index {
            return Err(format!(
                "edits[{}] and edits[{}] overlap in {path}. Merge them into one edit or target disjoint regions.",
                pair[0].edit_index, pair[1].edit_index
            ));
        }
    }
    let new_content = apply_replacements(content, &matched);
    if new_content == content {
        return Err(if total == 1 {
            format!(
                "No changes made to {path}. The replacement produced identical content. This might indicate an issue with special characters or the text not existing as expected."
            )
        } else {
            format!("No changes made to {path}. The replacements produced identical content.")
        });
    }
    Ok(Applied {
        new_content,
        replacements: matched,
    })
}

fn sorted(replacements: &[Replacement]) -> Vec<&Replacement> {
    let mut sorted: Vec<&Replacement> = replacements.iter().collect();
    sorted.sort_by_key(|replacement| replacement.match_index);
    sorted
}

/// Disjoint replacements, at offsets of `content`, applied in one pass.
#[must_use]
pub fn apply_replacements(content: &[u16], replacements: &[Replacement]) -> Vec<u16> {
    let mut out = Vec::with_capacity(content.len());
    let mut position = 0;
    for replacement in sorted(replacements) {
        out.extend_from_slice(
            &content[position.min(replacement.match_index)..replacement.match_index],
        );
        out.extend_from_slice(&replacement.new_text);
        position = replacement.match_index + replacement.match_length;
    }
    out.extend_from_slice(&content[position.min(content.len())..]);
    out
}

/// Write replacements matched in `normalize_to_lf(original)` into `original` itself: text outside them keeps its bytes
/// and line endings; line breaks in new text take the ending of the line where the replaced range starts.
#[must_use]
pub fn apply_to_original(original: &[u16], replacements: &[Replacement]) -> Vec<u16> {
    // Sorted, disjoint ranges only advance. Keep one lookahead instead of an index per line.
    let mut crlfs = original
        .windows(2)
        .enumerate()
        .filter(|(_, w)| w[0] == CR && w[1] == LF)
        .map(|(i, _)| i)
        .peekable();
    let mut crlf_before = 0;
    let mut to_original = |offset: usize| -> usize {
        while crlfs.next_if(|i| *i - crlf_before < offset).is_some() {
            crlf_before += 1;
        }
        offset + crlf_before
    };
    let mut out: Vec<u16> = Vec::with_capacity(original.len());
    let mut ends_with_cr = false;
    let mut push = |part: &[u16], out: &mut Vec<u16>| {
        if part.is_empty() {
            return;
        }
        if ends_with_cr && part[0] == LF {
            out.push(LF);
        }
        out.extend_from_slice(part);
        ends_with_cr = part.last() == Some(&CR);
    };
    // Sorted replacements share a forward-only newline cursor. Searching the
    // remainder of a long line once per match made replace-all quadratic.
    let mut feeds = original.iter().enumerate().filter_map(|(i, &u)| {
        (u == LF || (u == CR && original.get(i + 1) != Some(&LF))).then_some(i)
    });
    let mut next = feeds.next();
    let mut last = None;
    let mut position = 0;
    let mut converted = Vec::new();
    for replacement in sorted(replacements) {
        let start = to_original(replacement.match_index);
        push(&original[position.min(start)..start], &mut out);
        while next.is_some_and(|i| i < start) {
            last = next;
            next = feeds.next();
        }
        // The containing line's ending, falling back to the previous line for an unterminated tail.
        let ending: &[u16] = match next.or(last) {
            Some(i) if original[i] == CR => &[CR],
            Some(i) if i > 0 && original[i - 1] == CR => &[CR, LF],
            _ => &[LF],
        };
        if ending == [LF] || !replacement.new_text.contains(&LF) {
            push(&replacement.new_text, &mut out);
        } else {
            converted.clear();
            for &unit in &replacement.new_text {
                if unit == LF {
                    converted.extend_from_slice(ending);
                } else {
                    converted.push(unit);
                }
            }
            push(&converted, &mut out);
        }
        position = to_original(replacement.match_index + replacement.match_length);
    }
    push(&original[position.min(original.len())..], &mut out);
    out
}

#[must_use]
pub fn to_units(text: &str) -> Vec<u16> {
    units(text)
}

#[cfg(test)]
mod tests {
    use super::{Edit, apply_edits, find_all_occurrences, index_of, normalized_contents, to_units};

    #[test]
    fn repeated_prefixes_keep_exact_and_non_overlapping_utf16_offsets() {
        let pattern = format!("{}b", "a".repeat(4096));
        let file = to_units(&format!("𐐀{}{pattern}{pattern}", "a".repeat(100_000)));
        let needle = to_units(&pattern);
        assert_eq!(find_all_occurrences(&file, &needle), vec![100_002, 104_099]);
        assert_eq!(index_of(&file, &needle, 100_003), Some(104_099));
        assert_eq!(index_of(&file, &needle, 104_100), None);
        assert_eq!(
            find_all_occurrences(&to_units("‘x’ 'x'"), &to_units("'x'")),
            vec![4]
        );
        assert_eq!(
            find_all_occurrences(&to_units("‘x’"), &to_units("'x'")),
            vec![0]
        );
        assert_eq!(find_all_occurrences(&file, &[]), Vec::<usize>::new());
    }

    fn edit(old: &str, new: &str) -> Edit {
        Edit {
            old_text: to_units(old),
            new_text: to_units(new),
            replace_all: false,
        }
    }

    #[test]
    fn replace_all_follows_mixed_line_endings_including_the_unterminated_tail() {
        let input = to_units("x x\r\nx\nx\r\nx");
        let mut replace = edit("x", "a\nb");
        replace.replace_all = true;
        let changes = apply_edits(&super::normalize_to_lf(&input), &[replace], "file").unwrap();
        let output = super::apply_to_original(&input, &changes.replacements);
        assert_eq!(output, to_units("a\r\nb a\r\nb\r\na\nb\na\r\nb\r\na\r\nb"));
    }

    #[test]
    fn replace_all_respects_lone_carriage_returns_among_crlf_and_lf() {
        let input = to_units("x\rx\r\nx\nx\rx");
        let mut replace = edit("x", "a\nb");
        replace.replace_all = true;
        let changes = apply_edits(&super::normalize_to_lf(&input), &[replace], "file").unwrap();
        let output = super::apply_to_original(&input, &changes.replacements);
        assert_eq!(output, to_units("a\rb\ra\r\nb\r\na\nb\na\rb\ra\rb"));
        assert_eq!(super::normalize_to_lf(&output), changes.new_content);
    }

    /// Fuzzy edits of one batch normalize the file once, however many there are, and still land where the slow path did.
    #[test]
    fn a_fuzzy_batch_normalizes_the_file_once() {
        let content = to_units(
            "let a = \u{201c}one\u{201d};   \nlet b = \u{2018}two\u{2019};\nlet c = \u{2014}three;\n",
        );
        let edits = [
            edit("let a = \"one\";", "let a = 1;"),
            edit("let b = 'two';", "let b = 2;"),
            edit("let c = -three;", "let c = 3;"),
        ];
        let before = normalized_contents();
        let applied = apply_edits(&content, &edits, "f.ts").unwrap();
        assert_eq!(
            normalized_contents() - before,
            1,
            "the file was normalized per edit"
        );
        assert_eq!(
            String::from_utf16(&applied.new_content).unwrap(),
            "let a = 1;   \nlet b = 2;\nlet c = 3;\n"
        );
    }

    #[test]
    fn rejects_binary_nul_and_oversized_content_before_normalizing() {
        let binary = vec![b'a' as u16, 0, b'b' as u16];
        let err = apply_edits(&binary, &[edit("a", "b")], "bin.dat").unwrap_err();
        assert!(err.contains("NUL bytes"), "{err}");

        let huge = vec![b'a' as u16; super::MAX_EDITABLE_UTF16_UNITS + 1];
        let err = apply_edits(&huge, &[edit("a", "b")], "huge.log").unwrap_err();
        assert!(err.contains("too large"), "{err}");
    }
}

#[cfg(test)]
mod duplicate_tests {
    use super::{Edit, apply_edits, normalize_to_lf, to_units};

    fn refusal(file: &str, old: &str) -> String {
        let content = normalize_to_lf(&to_units(file));
        let edit = Edit {
            old_text: to_units(old),
            new_text: to_units("new"),
            replace_all: false,
        };
        apply_edits(&content, &[edit], "f.ts").err().unwrap()
    }

    const WAYS_OUT: &str = "replaceAll";

    #[test]
    fn whole_line_duplicates_list_lines_and_both_ways_out() {
        let message = refusal("y\nx = 1\nx = 1\n", "x = 1");
        assert!(message.starts_with(
            "Found 2 occurrences of the text in f.ts. The text must be unique. Please provide more context to make it unique."
        ));
        assert!(message.contains("line 2: \"y\" | \"x = 1\""), "{message}");
        assert!(
            message.contains("line 3: \"x = 1\" | \"x = 1\""),
            "{message}"
        );
        assert!(message.contains(WAYS_OUT) && message.contains("sourceSha256"));
        assert!(!message.contains("more."));
    }

    #[test]
    fn crlf_input_shows_lines_without_carriage_returns() {
        let message = refusal("a\r\nx\r\nb\r\nx\r\n", "x");
        assert!(message.contains("line 2: \"a\" | \"x\""), "{message}");
        assert!(message.contains("line 4: \"b\" | \"x\""), "{message}");
        assert!(!message.contains('\r') && !message.contains("\\r"));
    }

    #[test]
    fn multi_byte_text_is_cut_on_a_character_boundary() {
        for pad in [118, 119, 120] {
            let line = format!("{}𐐀 dup", "é".repeat(pad));
            let message = refusal(&format!("{line}\n{line}\n"), "dup");
            let cut = format!("{}𐐀", "é".repeat(pad));
            let expected = if pad == 120 {
                format!("\"{}…\"", "é".repeat(120))
            } else if pad == 119 {
                format!("\"{}…\"", "é".repeat(119))
            } else {
                format!("\"{cut}")
            };
            assert!(message.contains(&expected), "pad {pad}: {message}");
        }
    }

    #[test]
    fn a_match_on_the_first_line_has_no_line_before() {
        let message = refusal("x\nz\nx\n", "x");
        assert!(message.contains("line 1: \"x\";"), "{message}");
        assert!(message.contains("line 3: \"z\" | \"x\""), "{message}");
    }

    #[test]
    fn more_than_five_matches_show_five_and_count_the_rest() {
        let file: String = (1..=8).map(|n| format!("k{n}\nx\n")).collect();
        let message = refusal(&file, "x");
        assert!(message.starts_with("Found 8 occurrences"), "{message}");
        assert!(message.contains("line 10: \"k5\" | \"x\""), "{message}");
        assert!(!message.contains("line 12:"), "{message}");
        assert!(message.contains(" and 3 more."), "{message}");
    }

    #[test]
    fn a_multi_line_old_text_points_at_its_first_line() {
        let message = refusal("p\nfn a() {\n}\nq\nfn a() {\n}\n", "fn a() {\n}");
        assert!(
            message.contains("line 2: \"p\" | \"fn a() {\""),
            "{message}"
        );
        assert!(
            message.contains("line 5: \"q\" | \"fn a() {\""),
            "{message}"
        );
    }
}
