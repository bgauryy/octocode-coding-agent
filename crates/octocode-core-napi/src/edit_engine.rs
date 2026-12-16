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

/// Maximum line-edit budget for exact Myers diffing before falling back (`max_edits = None`) or giving up.
/// Keeps both working memory (`O(MAX_PRECISE_EDITS)`) and main-thread CPU time strictly bounded.
const MAX_PRECISE_EDITS: usize = 4_096;

fn strip_shared_edges(old: &[u32], new: &[u32]) -> (usize, usize) {
    let (n, m) = (old.len(), new.len());
    let mut prefix = 0;
    while prefix < n && prefix < m && old[prefix] == new[prefix] {
        prefix += 1;
    }
    let mut suffix = 0;
    while suffix < n - prefix && suffix < m - prefix && old[n - 1 - suffix] == new[m - 1 - suffix] {
        suffix += 1;
    }
    (prefix, suffix)
}

/// Linear-time replacement of the unshared middle when `max_edits` is uncapped and exact Myers exceeds budget.
fn coarse_edit(old: &[u32], new: &[u32]) -> Vec<Op> {
    let (prefix, suffix) = strip_shared_edges(old, new);
    let removed = old.len() - prefix - suffix;
    let added = new.len() - prefix - suffix;
    let mut ops = Vec::with_capacity(prefix + removed + added + suffix);
    ops.extend(std::iter::repeat_n(Op::Keep, prefix));
    ops.extend(std::iter::repeat_n(Op::Remove, removed));
    ops.extend(std::iter::repeat_n(Op::Add, added));
    ops.extend(std::iter::repeat_n(Op::Keep, suffix));
    ops
}

/// Finds a midpoint `(x, y)` on Myers' optimal middle snake of `old` vs `new` and its total edit distance `<= max_d`.
/// Uses only caller-supplied linear scratch slices `vf` and `vb` (no per-step allocations).
fn middle_snake(
    old: &[u32],
    new: &[u32],
    max_d: usize,
    vf: &mut [isize],
    vb: &mut [isize],
) -> Option<(usize, usize, usize)> {
    let (n, m) = (old.len(), new.len());
    if n.abs_diff(m) > max_d {
        return None;
    }
    let limit = (n + m).min(max_d);
    let d_max = limit.div_ceil(2);
    if d_max == 0 {
        return None;
    }
    let width = 2 * d_max + 3;
    if width > vf.len() || width > vb.len() {
        return None;
    }
    vf[..width].fill(-1);
    vb[..width].fill(-1);
    let off = (d_max + 1) as isize;
    let idx = |diag: isize| usize::try_from(diag + off).unwrap_or(0);
    let (n_i, m_i) = (n as isize, m as isize);
    let delta = n_i - m_i;
    let odd = (delta & 1) != 0;

    for d in 0..=d_max as isize {
        let mut k = -d;
        while k <= d {
            let down = if k < d { vf[idx(k + 1)] } else { -1 };
            let right = if k > -d { vf[idx(k - 1)] } else { -1 };
            let mut x = match (down >= 0, right >= 0) {
                (false, false) => {
                    if d == 0 {
                        0
                    } else {
                        vf[idx(k)] = -1;
                        k += 2;
                        continue;
                    }
                }
                (true, false) => down,
                (false, true) => right + 1,
                (true, true) => {
                    if right < down {
                        down
                    } else {
                        right + 1
                    }
                }
            };
            let mut y = x - k;
            if x > n_i || y < 0 || y > m_i {
                vf[idx(k)] = -1;
                k += 2;
                continue;
            }
            while (x as usize) < n && (y as usize) < m && old[x as usize] == new[y as usize] {
                x += 1;
                y += 1;
            }
            vf[idx(k)] = x;
            if odd && d > 0 {
                let edits = 2 * (d as usize) - 1;
                let c = delta - k;
                if edits <= limit && c > -d && c < d {
                    let u = vb[idx(c)];
                    if u >= 0 && (x + u) as usize >= n {
                        return Some((x as usize, y as usize, edits));
                    }
                }
            }
            k += 2;
        }

        let mut c = -d;
        while c <= d {
            let down = if c < d { vb[idx(c + 1)] } else { -1 };
            let right = if c > -d { vb[idx(c - 1)] } else { -1 };
            let mut u = match (down >= 0, right >= 0) {
                (false, false) => {
                    if d == 0 {
                        0
                    } else {
                        vb[idx(c)] = -1;
                        c += 2;
                        continue;
                    }
                }
                (true, false) => down,
                (false, true) => right + 1,
                (true, true) => {
                    if right < down {
                        down
                    } else {
                        right + 1
                    }
                }
            };
            let mut w = u - c;
            if u > n_i || w < 0 || w > m_i {
                vb[idx(c)] = -1;
                c += 2;
                continue;
            }
            while (u as usize) < n
                && (w as usize) < m
                && old[n - 1 - u as usize] == new[m - 1 - w as usize]
            {
                u += 1;
                w += 1;
            }
            vb[idx(c)] = u;
            if !odd {
                let edits = 2 * (d as usize);
                let k = delta - c;
                if edits <= limit && k >= -d && k <= d {
                    let x = vf[idx(k)];
                    if x >= 0 && (x + u) as usize >= n {
                        let y = x - k;
                        return Some((x as usize, y as usize, edits));
                    }
                }
            }
            c += 2;
        }
    }
    None
}

fn append_diff(
    old: &[u32],
    new: &[u32],
    max_d: usize,
    vf: &mut [isize],
    vb: &mut [isize],
    ops: &mut Vec<Op>,
) -> bool {
    let (prefix, suffix) = strip_shared_edges(old, new);
    let old_mid = &old[prefix..old.len() - suffix];
    let new_mid = &new[prefix..new.len() - suffix];

    match (old_mid.len(), new_mid.len()) {
        (0, 0) => {
            ops.extend(std::iter::repeat_n(Op::Keep, prefix + suffix));
            true
        }
        (0, added) => {
            if added > max_d {
                return false;
            }
            ops.extend(std::iter::repeat_n(Op::Keep, prefix));
            ops.extend(std::iter::repeat_n(Op::Add, added));
            ops.extend(std::iter::repeat_n(Op::Keep, suffix));
            true
        }
        (removed, 0) => {
            if removed > max_d {
                return false;
            }
            ops.extend(std::iter::repeat_n(Op::Keep, prefix));
            ops.extend(std::iter::repeat_n(Op::Remove, removed));
            ops.extend(std::iter::repeat_n(Op::Keep, suffix));
            true
        }
        (1, 1) => {
            if max_d < 2 {
                return false;
            }
            ops.extend(std::iter::repeat_n(Op::Keep, prefix));
            ops.push(Op::Remove);
            ops.push(Op::Add);
            ops.extend(std::iter::repeat_n(Op::Keep, suffix));
            true
        }
        (n_mid, m_mid) => {
            let Some((sx, sy, total_d)) = middle_snake(old_mid, new_mid, max_d, vf, vb) else {
                return false;
            };
            ops.extend(std::iter::repeat_n(Op::Keep, prefix));
            if (sx == 0 && sy == 0) || (sx == n_mid && sy == m_mid) {
                ops.extend(std::iter::repeat_n(Op::Remove, n_mid));
                ops.extend(std::iter::repeat_n(Op::Add, m_mid));
            } else {
                if !append_diff(&old_mid[..sx], &new_mid[..sy], total_d, vf, vb, ops) {
                    return false;
                }
                if !append_diff(&old_mid[sx..], &new_mid[sy..], total_d, vf, vb, ops) {
                    return false;
                }
            }
            ops.extend(std::iter::repeat_n(Op::Keep, suffix));
            true
        }
    }
}

/// Myers' shortest edit script of `old` to `new` (line ids) in linear working space, or `None` when it needs more than
/// `max_edits` (capped at [`MAX_PRECISE_EDITS`]) edits.
fn shortest_edit(old: &[u32], new: &[u32], max_edits: usize) -> Option<Vec<Op>> {
    let limit = max_edits.min(MAX_PRECISE_EDITS);
    let (prefix, suffix) = strip_shared_edges(old, new);
    let old_mid = &old[prefix..old.len() - suffix];
    let new_mid = &new[prefix..new.len() - suffix];
    if old_mid.len().abs_diff(new_mid.len()) > limit {
        return None;
    }
    let d_max = (old_mid.len() + new_mid.len()).min(limit).div_ceil(2);
    let scratch_len = 2 * d_max + 3;
    let mut vf = vec![-1_isize; scratch_len];
    let mut vb = vec![-1_isize; scratch_len];
    let mut ops = Vec::new();
    append_diff(old, new, limit, &mut vf, &mut vb, &mut ops).then_some(ops)
}

/// The line diff of `before` to `after` as runs, a removed run before the added run that replaces it; `None` when
/// `max_edits` is set and it needs more than `max_edits` (up to [`MAX_PRECISE_EDITS`]) line edits (the host then keeps
/// a coarser diff). When `max_edits` is `None`, inputs exceeding [`MAX_PRECISE_EDITS`] fall back to linear-time middle
/// replacement so memory and CPU stay bounded.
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
    let ops = match max_edits {
        Some(cap) => shortest_edit(&old_ids, &new_ids, cap as usize)?,
        None => shortest_edit(&old_ids, &new_ids, MAX_PRECISE_EDITS)
            .unwrap_or_else(|| coarse_edit(&old_ids, &new_ids)),
    };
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

    #[cfg(unix)]
    fn max_rss_bytes() -> u64 {
        let mut usage = std::mem::MaybeUninit::<libc::rusage>::zeroed();
        // SAFETY: `usage` points to valid writable `libc::rusage` storage for `getrusage`.
        let rc = unsafe { libc::getrusage(libc::RUSAGE_SELF, usage.as_mut_ptr()) };
        if rc != 0 {
            return 0;
        }
        // SAFETY: `getrusage` succeeded and initialized `usage`.
        let rss = unsafe { usage.assume_init() }.ru_maxrss;
        let raw = u64::try_from(rss).unwrap_or(0);
        if cfg!(target_os = "macos") {
            raw
        } else {
            raw.saturating_mul(1024)
        }
    }

    #[test]
    fn diffs_large_unrelated_inputs_without_quadratic_memory() {
        for count in [1_800_usize, 8_500] {
            let old_str: String = (0..count).map(|i| format!("old-line-{i}\n")).collect();
            let new_str: String = (0..count).map(|i| format!("new-line-{i}\n")).collect();
            let before_rss = {
                #[cfg(unix)]
                {
                    max_rss_bytes()
                }
                #[cfg(not(unix))]
                {
                    0_u64
                }
            };
            let parts = file_diff_lines(
                Utf16String::from(old_str.clone()),
                Utf16String::from(new_str.clone()),
                None,
            );
            assert!(parts.is_some(), "expected diff parts for {count} lines");
            let parts = parts.unwrap_or_default();
            let mut reconstructed_old = String::new();
            let mut reconstructed_new = String::new();
            for part in &parts {
                let piece = String::from_utf16_lossy(&part.value);
                if !part.added {
                    reconstructed_old.push_str(&piece);
                }
                if !part.removed {
                    reconstructed_new.push_str(&piece);
                }
            }
            assert_eq!(reconstructed_old, old_str);
            assert_eq!(reconstructed_new, new_str);
            #[cfg(unix)]
            {
                let delta_rss = max_rss_bytes().saturating_sub(before_rss);
                assert!(
                    delta_rss < 64 * 1024 * 1024,
                    "diffing {count} lines grew max RSS by {delta_rss} bytes (>= 64 MiB)"
                );
            }
        }
    }

    #[test]
    fn linear_space_myers_matches_optimal_edit_distance_across_patterns() {
        fn lcs_distance(a: &[u32], b: &[u32]) -> usize {
            let mut dp = vec![0_usize; b.len() + 1];
            for &x in a {
                let mut prev = 0;
                for (j, &y) in b.iter().enumerate() {
                    let temp = dp[j + 1];
                    dp[j + 1] = if x == y {
                        prev + 1
                    } else {
                        dp[j + 1].max(dp[j])
                    };
                    prev = temp;
                }
            }
            a.len() + b.len() - 2 * dp[b.len()]
        }

        let cases: &[(&[u32], &[u32])] = &[
            (&[], &[]),
            (&[1], &[2]),
            (&[1, 2], &[2, 1]),
            (&[1, 2, 3, 4], &[2, 4, 1, 3]),
            (&[1, 1, 2, 1, 3], &[2, 1, 1, 3, 2]),
            (&[0, 1, 2, 3, 4, 5, 6], &[0, 3, 1, 4, 5, 2, 6, 7]),
            (&[5, 6, 7, 1, 2, 3], &[1, 2, 3, 8, 9]),
        ];
        for &(old, new) in cases {
            let expected_d = lcs_distance(old, new);
            if expected_d > 0 {
                assert!(shortest_edit(old, new, expected_d - 1).is_none());
            }
            let ops = shortest_edit(old, new, expected_d).unwrap_or_default();
            let edits = ops.iter().filter(|&&op| op != Op::Keep).count();
            assert_eq!(edits, expected_d, "old={old:?} new={new:?}");
            let mut got_old = Vec::new();
            let mut got_new = Vec::new();
            let (mut i, mut j) = (0, 0);
            for op in ops {
                match op {
                    Op::Keep => {
                        assert_eq!(old[i], new[j]);
                        got_old.push(old[i]);
                        got_new.push(new[j]);
                        i += 1;
                        j += 1;
                    }
                    Op::Remove => {
                        got_old.push(old[i]);
                        i += 1;
                    }
                    Op::Add => {
                        got_new.push(new[j]);
                        j += 1;
                    }
                }
            }
            assert_eq!(got_old, old);
            assert_eq!(got_new, new);
        }
    }
}
