//! The file tool's edit engine for the TypeScript host (`core/tools/edit-diff.ts` binds it). Strings cross as UTF-16
//! so offsets are the host's own.

use napi::bindgen_prelude::Utf16String;
use napi_derive::napi;
use octocode_core_tools::edit_engine::{self, Edit, Replacement};

/// One edit as the file tool sends it.
#[napi(object)]
pub struct EngineEditJs {
    pub old_text: Utf16String,
    pub new_text: Utf16String,
    pub replace_all: Option<bool>,
}

/// A matched span of the LF-normalized content and its replacement (UTF-16 offsets).
#[napi(object)]
pub struct EngineReplacementJs {
    pub edit_index: u32,
    pub match_index: u32,
    pub match_length: u32,
    pub new_text: Utf16String,
}

/// The edits applied, or the refusal text in `error`.
#[napi(object)]
pub struct EngineAppliedJs {
    pub new_content: Option<Utf16String>,
    pub replacements: Option<Vec<EngineReplacementJs>>,
    pub error: Option<String>,
}

fn unit_count(value: usize) -> u32 {
    u32::try_from(value).unwrap_or(u32::MAX)
}

fn replacement_in(replacement: EngineReplacementJs) -> Replacement {
    Replacement {
        edit_index: replacement.edit_index as usize,
        match_index: replacement.match_index as usize,
        match_length: replacement.match_length as usize,
        new_text: replacement.new_text.to_vec(),
    }
}

/// Apply `edits` to LF-normalized `content`; the result, or the refusal text.
#[napi]
pub fn file_apply_edits(
    content: Utf16String,
    edits: Vec<EngineEditJs>,
    path: String,
) -> EngineAppliedJs {
    let edits: Vec<Edit> = edits
        .into_iter()
        .map(|edit| Edit {
            old_text: edit.old_text.to_vec(),
            new_text: edit.new_text.to_vec(),
            replace_all: edit.replace_all == Some(true),
        })
        .collect();
    match edit_engine::apply_edits(&content, &edits, &path) {
        Ok(applied) => EngineAppliedJs {
            new_content: Some(applied.new_content.into()),
            replacements: Some(
                applied
                    .replacements
                    .into_iter()
                    .map(|replacement| EngineReplacementJs {
                        edit_index: unit_count(replacement.edit_index),
                        match_index: unit_count(replacement.match_index),
                        match_length: unit_count(replacement.match_length),
                        new_text: replacement.new_text.into(),
                    })
                    .collect(),
            ),
            error: None,
        },
        Err(error) => EngineAppliedJs {
            new_content: None,
            replacements: None,
            error: Some(error),
        },
    }
}

/// Write replacements matched in the LF-normalized text into `original`, keeping its line endings.
#[napi]
pub fn file_apply_to_original(
    original: Utf16String,
    replacements: Vec<EngineReplacementJs>,
) -> Utf16String {
    let replacements: Vec<Replacement> = replacements.into_iter().map(replacement_in).collect();
    edit_engine::apply_to_original(&original, &replacements).into()
}

/// All non-overlapping matches of `old_text` in LF-normalized `content`; exact spelling wins over quote-only.
#[napi]
pub fn file_find_all_occurrences(content: Utf16String, old_text: Utf16String) -> Vec<u32> {
    edit_engine::find_all_occurrences(&content, &old_text)
        .into_iter()
        .map(unit_count)
        .collect()
}

/// One run of a line diff: lines both sides share, lines only the old side has (`removed`) or only the new side has
/// (`added`). `value` is the run's text with its line endings.
#[napi(object)]
pub struct DiffPartJs {
    pub value: Utf16String,
    pub count: u32,
    pub added: bool,
    pub removed: bool,
}

#[derive(Clone, Copy, PartialEq)]
enum Op {
    Keep,
    Remove,
    Add,
}

/// The lines of `text`, each with its `\n`; the last may lack one. Ranges are UTF-16 offsets.
fn line_ranges(text: &[u16]) -> Vec<(usize, usize)> {
    let mut lines = Vec::new();
    let mut start = 0;
    for (at, unit) in text.iter().enumerate() {
        if *unit == u16::from(b'\n') {
            lines.push((start, at + 1));
            start = at + 1;
        }
    }
    if start < text.len() {
        lines.push((start, text.len()));
    }
    lines
}

/// The id of each line of `text`: equal lines, in either text, share one.
fn line_ids<'a>(
    ids: &mut std::collections::HashMap<&'a [u16], u32>,
    text: &'a [u16],
    lines: &[(usize, usize)],
) -> Vec<u32> {
    lines
        .iter()
        .map(|(start, end)| {
            let next = u32::try_from(ids.len()).unwrap_or(u32::MAX);
            *ids.entry(&text[*start..*end]).or_insert(next)
        })
        .collect()
}

/// Myers' shortest edit script of `old` to `new` (line ids), or `None` when it needs more than `max_edits` edits.
fn shortest_edit(old: &[u32], new: &[u32], max_edits: usize) -> Option<Vec<Op>> {
    let (n, m) = (old.len(), new.len());
    let max = (n + m).min(max_edits);
    let at = |k: isize| usize::try_from(k + max as isize + 1).unwrap_or(0);
    let mut v = vec![0_usize; 2 * max + 3];
    let mut trace: Vec<Vec<usize>> = Vec::new();
    let mut found = None;
    'search: for d in 0..=max as isize {
        trace.push(v.clone());
        let mut k = -d;
        while k <= d {
            let mut x = if k == -d || (k != d && v[at(k - 1)] < v[at(k + 1)]) {
                v[at(k + 1)]
            } else {
                v[at(k - 1)] + 1
            };
            let mut y = usize::try_from(x as isize - k).unwrap_or(0);
            while x < n && y < m && old[x] == new[y] {
                x += 1;
                y += 1;
            }
            v[at(k)] = x;
            if x >= n && y >= m {
                found = Some(d);
                break 'search;
            }
            k += 2;
        }
    }
    let mut d = found?;
    let (mut x, mut y) = (n as isize, m as isize);
    let mut ops = Vec::new();
    while d > 0 {
        let before = &trace[usize::try_from(d).unwrap_or(0)];
        let k = x - y;
        let previous = if k == -d || (k != d && before[at(k - 1)] < before[at(k + 1)]) {
            k + 1
        } else {
            k - 1
        };
        let prev_x = before[at(previous)] as isize;
        let prev_y = prev_x - previous;
        while x > prev_x && y > prev_y {
            ops.push(Op::Keep);
            x -= 1;
            y -= 1;
        }
        ops.push(if x == prev_x { Op::Add } else { Op::Remove });
        x = prev_x;
        y = prev_y;
        d -= 1;
    }
    ops.extend(std::iter::repeat_n(
        Op::Keep,
        usize::try_from(x).unwrap_or(0),
    ));
    ops.reverse();
    Some(ops)
}

/// The line diff of `before` to `after` as runs, a removed run before the added run that replaces it; `None` when it
/// needs more than `max_edits` line edits (the host then keeps a coarser diff).
#[napi]
#[must_use]
pub fn file_diff_lines(
    before: Utf16String,
    after: Utf16String,
    max_edits: Option<u32>,
) -> Option<Vec<DiffPartJs>> {
    let (before, after) = (before.to_vec(), after.to_vec());
    let old_lines = line_ranges(&before);
    let new_lines = line_ranges(&after);
    let mut ids = std::collections::HashMap::new();
    let old_ids = line_ids(&mut ids, &before, &old_lines);
    let new_ids = line_ids(&mut ids, &after, &new_lines);
    let cap = max_edits.map_or(usize::MAX, |cap| cap as usize);
    let ops = shortest_edit(&old_ids, &new_ids, cap)?;
    let (mut old_at, mut new_at) = (0_usize, 0_usize);
    let mut parts: Vec<DiffPartJs> = Vec::new();
    let mut index = 0;
    while index < ops.len() {
        let start = index;
        let keep = ops[index] == Op::Keep;
        while index < ops.len() && (ops[index] == Op::Keep) == keep {
            index += 1;
        }
        let run = &ops[start..index];
        let text = |lines: &[(usize, usize)], from: usize, count: usize, source: &[u16]| {
            if count == 0 {
                return Utf16String::from(Vec::<u16>::new());
            }
            Utf16String::from(source[lines[from].0..lines[from + count - 1].1].to_vec())
        };
        let count = |kind: Op| run.iter().filter(|op| **op == kind).count();
        if keep {
            let kept = run.len();
            parts.push(DiffPartJs {
                value: text(&new_lines, new_at, kept, &after),
                count: u32::try_from(kept).unwrap_or(u32::MAX),
                added: false,
                removed: false,
            });
            old_at += kept;
            new_at += kept;
        } else {
            let (removed, added) = (count(Op::Remove), count(Op::Add));
            if removed > 0 {
                parts.push(DiffPartJs {
                    value: text(&old_lines, old_at, removed, &before),
                    count: u32::try_from(removed).unwrap_or(u32::MAX),
                    added: false,
                    removed: true,
                });
            }
            if added > 0 {
                parts.push(DiffPartJs {
                    value: text(&new_lines, new_at, added, &after),
                    count: u32::try_from(added).unwrap_or(u32::MAX),
                    added: true,
                    removed: false,
                });
            }
            old_at += removed;
            new_at += added;
        }
    }
    Some(parts)
}

#[cfg(test)]
mod diff_tests {
    use super::*;

    fn edit(old: &str, new: &str, cap: usize) -> Option<String> {
        let (o, n): (Vec<u16>, Vec<u16>) =
            (old.encode_utf16().collect(), new.encode_utf16().collect());
        let mut ids = std::collections::HashMap::new();
        let a = line_ids(&mut ids, &o, &line_ranges(&o));
        let b = line_ids(&mut ids, &n, &line_ranges(&n));
        shortest_edit(&a, &b, cap).map(|ops| {
            ops.iter()
                .map(|op| match op {
                    Op::Keep => '=',
                    Op::Remove => '-',
                    Op::Add => '+',
                })
                .collect()
        })
    }

    #[test]
    fn finds_the_shortest_script() {
        assert_eq!(edit("a\nb\nc\n", "a\nx\nc\n", 100).as_deref(), Some("=-+="));
        assert_eq!(edit("", "a\n", 100).as_deref(), Some("+"));
        assert_eq!(edit("a\n", "", 100).as_deref(), Some("-"));
        assert_eq!(edit("a\nb\n", "a\nb\n", 100).as_deref(), Some("=="));
        assert_eq!(edit("a\nb", "a\nb\n", 100).as_deref(), Some("=-+"));
    }

    #[test]
    fn gives_up_past_the_edit_cap() {
        assert_eq!(edit("a\nb\nc\n", "x\ny\nz\n", 2), None);
        assert!(edit("a\nb\nc\n", "x\ny\nz\n", 6).is_some());
    }
}
