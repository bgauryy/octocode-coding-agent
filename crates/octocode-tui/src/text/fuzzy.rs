//! Fuzzy matching for the `@` file popup, the `/` command popup and picker search.
//!
//! A port of `packages/tui/src/fuzzy.ts`: `fuzzy_match` (lower score
//! is better, used by `fuzzy_filter` for commands, pickers and arguments) and `PathMatcher` (higher score is better,
//! with matched positions for highlighting, used for `@` paths). `rank` keeps the foundation signature.

/// One scored candidate: its index in the input and its rank score (higher is better).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Scored {
    pub index: usize,
    pub score: u32,
}

/// The result of `fuzzy_match`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FuzzyMatch {
    pub matches: bool,
    /// Lower is better.
    pub score: f64,
}

fn lower_char(ch: char) -> char {
    ch.to_lowercase().next().unwrap_or(ch)
}

fn lower_chars(text: &str) -> Vec<char> {
    text.chars().map(lower_char).collect()
}

fn is_word_boundary(ch: char) -> bool {
    ch.is_whitespace() || matches!(ch, '-' | '_' | '.' | '/' | ':')
}

fn match_query(query: &[char], text: &[char]) -> FuzzyMatch {
    let no = FuzzyMatch {
        matches: false,
        score: 0.0,
    };
    if query.is_empty() {
        return FuzzyMatch {
            matches: true,
            score: 0.0,
        };
    }
    if query.len() > text.len() {
        return no;
    }
    let mut score = 0.0f64;
    let mut last: isize = -1;
    let mut consecutive = 0i32;
    for &wanted in query {
        let from = usize::try_from(last + 1).unwrap_or(0);
        let Some(offset) = text
            .get(from..)
            .and_then(|rest| rest.iter().position(|&ch| ch == wanted))
        else {
            return no;
        };
        let i = from + offset;
        let boundary = i == 0 || text.get(i - 1).is_some_and(|&prev| is_word_boundary(prev));
        if last == i as isize - 1 {
            consecutive += 1;
            score -= f64::from(consecutive * 5);
        } else {
            consecutive = 0;
            if last >= 0 {
                score += (i as isize - last - 1) as f64 * 2.0;
            }
        }
        if boundary {
            score -= 10.0;
        }
        score += i as f64 * 0.1;
        last = i as isize;
    }
    if query == text {
        score -= 100.0;
    }
    FuzzyMatch {
        matches: true,
        score,
    }
}

/// `letters+digits` as `digits+letters` and the reverse (`gpt5` finds `5gpt`), else `None`.
fn swapped(query: &[char]) -> Option<Vec<char>> {
    let letters = query
        .iter()
        .take_while(|ch| ch.is_ascii_lowercase())
        .count();
    let digits = query[letters..]
        .iter()
        .take_while(|ch| ch.is_ascii_digit())
        .count();
    if letters > 0 && digits > 0 && letters + digits == query.len() {
        let mut out = query[letters..].to_vec();
        out.extend_from_slice(&query[..letters]);
        return Some(out);
    }
    let digits = query.iter().take_while(|ch| ch.is_ascii_digit()).count();
    let letters = query[digits..]
        .iter()
        .take_while(|ch| ch.is_ascii_lowercase())
        .count();
    if digits > 0 && letters > 0 && digits + letters == query.len() {
        let mut out = query[digits..].to_vec();
        out.extend_from_slice(&query[..digits]);
        return Some(out);
    }
    None
}

/// All of `query`'s characters appear in `text` in order (not necessarily adjacent). Lower scores are better:
/// consecutive runs and word starts lower it, gaps and late hits raise it, an exact match wins outright.
pub fn fuzzy_match(query: &str, text: &str) -> FuzzyMatch {
    fuzzy_match_chars(&lower_chars(query), &lower_chars(text))
}

fn fuzzy_match_chars(query: &[char], text: &[char]) -> FuzzyMatch {
    let primary = match_query(query, text);
    if primary.matches {
        return primary;
    }
    let Some(other) = swapped(query) else {
        return primary;
    };
    let alternative = match_query(&other, text);
    if alternative.matches {
        FuzzyMatch {
            matches: true,
            score: alternative.score + 5.0,
        }
    } else {
        primary
    }
}

/// Indices of `items` matching `query`, best first. Whitespace- and slash-separated tokens must all match; an empty
/// query keeps the order. Equal scores keep the input order.
pub fn fuzzy_filter<S: AsRef<str>>(items: &[S], query: &str) -> Vec<usize> {
    let tokens: Vec<Vec<char>> = query
        .split(|ch: char| ch.is_whitespace() || ch == '/')
        .filter(|token| !token.is_empty())
        .map(lower_chars)
        .collect();
    if tokens.is_empty() {
        return (0..items.len()).collect();
    }
    let mut hits: Vec<(usize, f64)> = Vec::new();
    for (index, item) in items.iter().enumerate() {
        let text = lower_chars(item.as_ref());
        let mut total = 0.0;
        let mut all = true;
        for token in &tokens {
            let hit = fuzzy_match_chars(token, &text);
            if hit.matches {
                total += hit.score;
            } else {
                all = false;
                break;
            }
        }
        if all {
            hits.push((index, total));
        }
    }
    hits.sort_by(|a, b| a.1.total_cmp(&b.1));
    hits.into_iter().map(|(index, _)| index).collect()
}

const SEGMENT_START_BONUS: f64 = 8.0;
const BOUNDARY_BONUS: f64 = 6.0;
const CAMEL_BONUS: f64 = 5.0;
const CONSECUTIVE_BONUS: f64 = 6.0;
const BASENAME_CHAR_BONUS: f64 = 3.0;
const BASENAME_ALL_BONUS: f64 = 12.0;
const GAP_START_PENALTY: f64 = 3.0;
const GAP_EXTEND_PENALTY: f64 = 1.0;

/// A path match: higher scores are better.
#[derive(Debug, Clone, PartialEq)]
pub struct PathMatch {
    pub score: f64,
    /// Character indexes (not bytes) of each matched query character, ascending.
    pub positions: Vec<usize>,
}

fn char_bonus(path: &[char], index: usize) -> f64 {
    if index == 0 {
        return SEGMENT_START_BONUS;
    }
    let prev = path[index - 1];
    if prev == '/' {
        return SEGMENT_START_BONUS;
    }
    if matches!(prev, '.' | '-' | '_' | ' ') {
        return BOUNDARY_BONUS;
    }
    let current = path[index];
    let current_is_upper = lower_char(current) != current;
    let prev_is_lower_letter = lower_char(prev) == prev && prev.to_uppercase().next() != Some(prev);
    if current_is_upper && prev_is_lower_letter {
        return CAMEL_BONUS;
    }
    0.0
}

/// Scores query/path alignments; the matrices are reused between paths.
#[derive(Debug, Default)]
pub struct PathMatcher {
    h: Vec<f64>,
    prev: Vec<i32>,
}

impl PathMatcher {
    /// Best alignment of `query` as a subsequence of `path`, or `None`. Rewards basename hits, segment starts,
    /// camelCase humps, `.`/`-`/`_` boundaries and consecutive runs; penalizes gaps, depth and length. A `/` in the
    /// query only matches a `/`, and characters between two slashes cannot span path segments. Matching is case
    /// sensitive only when the query holds an uppercase letter.
    pub fn match_path(&mut self, query: &str, path: &str) -> Option<PathMatch> {
        let original: Vec<char> = path.chars().collect();
        let case_sensitive = query != query.to_lowercase();
        let q: Vec<char> = if case_sensitive {
            query.chars().collect()
        } else {
            lower_chars(query)
        };
        self.match_chars(&q, &original, case_sensitive)
    }

    fn match_chars(
        &mut self,
        q: &[char],
        original: &[char],
        case_sensitive: bool,
    ) -> Option<PathMatch> {
        let m = q.len();
        let n = original.len();
        if m == 0 {
            return Some(PathMatch {
                score: 0.0,
                positions: Vec::new(),
            });
        }
        if m > n {
            return None;
        }
        let text: Vec<char> = if case_sensitive {
            original.to_vec()
        } else {
            original.iter().map(|&ch| lower_char(ch)).collect()
        };
        // Cheap subsequence check before the quadratic alignment.
        let mut from = 0usize;
        for &wanted in q {
            let at = text[from..].iter().position(|&ch| ch == wanted)?;
            from += at + 1;
        }

        let base_start = original
            .iter()
            .rposition(|&ch| ch == '/')
            .map_or(0, |at| at + 1);
        self.h.clear();
        self.h.resize(m * n, f64::NEG_INFINITY);
        self.prev.clear();
        self.prev.resize(m * n, -1);
        for i in 0..m {
            let same_segment = i > 0 && q[i] != '/' && q[i - 1] != '/';
            let mut run_score = f64::NEG_INFINITY;
            let mut run_from: i32 = -1;
            for j in 0..n {
                if i > 0 && j >= 2 {
                    if same_segment && text[j - 1] == '/' {
                        run_score = f64::NEG_INFINITY;
                        run_from = -1;
                    } else {
                        run_score -= GAP_EXTEND_PENALTY;
                        let gapped = self.h[(i - 1) * n + j - 2] - GAP_START_PENALTY;
                        if gapped > run_score {
                            run_score = gapped;
                            run_from = (j - 2) as i32;
                        }
                    }
                }
                if text[j] != q[i] {
                    continue;
                }
                let own = char_bonus(original, j)
                    + if j >= base_start {
                        BASENAME_CHAR_BONUS
                    } else {
                        0.0
                    };
                if i == 0 {
                    self.h[j] = own;
                    continue;
                }
                let mut best = run_score;
                let mut best_from = run_from;
                if j >= 1 {
                    let consecutive = self.h[(i - 1) * n + j - 1] + CONSECUTIVE_BONUS;
                    if consecutive > best {
                        best = consecutive;
                        best_from = (j - 1) as i32;
                    }
                }
                if best == f64::NEG_INFINITY {
                    continue;
                }
                self.h[i * n + j] = best + own;
                self.prev[i * n + j] = best_from;
            }
        }

        let mut end: Option<usize> = None;
        let mut score = f64::NEG_INFINITY;
        for j in 0..n {
            let value = self.h[(m - 1) * n + j];
            if value > score {
                score = value;
                end = Some(j);
            }
        }
        let mut column = end?;
        let mut positions = vec![0usize; m];
        for i in (0..m).rev() {
            positions[i] = column;
            if i > 0 {
                column = usize::try_from(self.prev[i * n + column]).ok()?;
            }
        }
        if positions[0] >= base_start {
            score += BASENAME_ALL_BONUS;
        }
        let depth = original[..base_start]
            .iter()
            .filter(|&&ch| ch == '/')
            .count();
        score -= depth as f64 * 0.5 + n as f64 * 0.05;
        Some(PathMatch { score, positions })
    }
}

/// One-off path match (allocates its matrices).
#[cfg(test)]
pub fn match_path(query: &str, path: &str) -> Option<PathMatch> {
    PathMatcher::default().match_path(query, path)
}

/// Ranks `candidates` against `query`, best first, at most `limit`. An empty query keeps the input order.
/// `paths` scores with `PathMatcher` (ties: shorter, then alphabetical); otherwise `fuzzy_filter`.
pub fn rank<S: AsRef<str>>(
    candidates: &[S],
    query: &str,
    limit: usize,
    paths: bool,
) -> Vec<Scored> {
    if query.is_empty() {
        return (0..candidates.len().min(limit))
            .map(|index| Scored { index, score: 0 })
            .collect();
    }
    let order: Vec<usize> = if paths {
        let mut matcher = PathMatcher::default();
        let mut hits: Vec<(usize, f64)> = candidates
            .iter()
            .enumerate()
            .filter_map(|(index, candidate)| {
                matcher
                    .match_path(query, candidate.as_ref())
                    .map(|hit| (index, hit.score))
            })
            .collect();
        hits.sort_by(|a, b| {
            b.1.total_cmp(&a.1)
                .then_with(|| {
                    candidates[a.0]
                        .as_ref()
                        .len()
                        .cmp(&candidates[b.0].as_ref().len())
                })
                .then_with(|| candidates[a.0].as_ref().cmp(candidates[b.0].as_ref()))
        });
        hits.into_iter().map(|(index, _)| index).collect()
    } else {
        fuzzy_filter(candidates, query)
    };
    let total = order.len();
    order
        .into_iter()
        .take(limit)
        .enumerate()
        .map(|(rank, index)| Scored {
            index,
            score: u32::try_from(total - rank).unwrap_or(u32::MAX),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ranks_paths() {
        let files = [
            "crates/octocode-tui/src/main.rs",
            "crates/octocode-tui/src/ui/popup.rs",
            "README.md",
        ];
        let hits = rank(&files, "popup", 5, true);
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].index, 1);
    }

    #[test]
    fn keeps_order_for_an_empty_query() {
        let items = ["b", "a", "c"];
        let hits = rank(&items, "", 2, false);
        assert_eq!(
            hits.iter().map(|hit| hit.index).collect::<Vec<_>>(),
            vec![0, 1]
        );
    }

    #[test]
    fn an_exact_match_beats_a_prefix_and_a_subsequence() {
        let items = ["model", "models", "mode-l", "compact"];
        let order = fuzzy_filter(&items, "model");
        assert_eq!(items[order[0]], "model");
        assert!(!order.iter().any(|&i| items[i] == "compact"));
    }

    #[test]
    fn scores_follow_node_fuzzy_match() {
        let close = |a: f64, b: f64| (a - b).abs() < 1e-9;
        // As in Node, a hit at column 0 already counts as a run (`lastMatchIndex === i - 1` with -1): `m` is a run
        // of 1 (-5) at a word start (-10); `o` a run of 2 (-10) one column in (+0.1).
        assert!(close(fuzzy_match("mo", "model").score, -24.9));
        // A gap resets the run and costs 2 per skipped character: `m` (-15), `d` after one skipped (+2, +0.2).
        assert!(close(fuzzy_match("md", "model").score, -12.8));
        // An exact match gains 100 more: -15, -9.9, -14.8, then -100.
        assert!(close(fuzzy_match("new", "new").score, -139.7));
        // A swapped letters+digits query costs 5 over the direct match of `5gpt` (-159.4).
        assert!(close(fuzzy_match("gpt5", "5gpt").score, -154.4));
        assert!(!fuzzy_match("abc", "ab").matches);
        assert!(fuzzy_match("", "anything").matches);
    }

    #[test]
    fn letters_and_digits_match_swapped() {
        let items = ["5gpt", "other"];
        assert_eq!(fuzzy_filter(&items, "gpt5"), vec![0]);
    }

    #[test]
    fn every_token_must_match() {
        let items = ["openai/gpt-5", "openai/o3", "anthropic/gpt-5"];
        assert_eq!(fuzzy_filter(&items, "openai gpt"), vec![0]);
        assert_eq!(fuzzy_filter(&items, "gpt/5").len(), 2);
    }

    #[test]
    fn path_match_prefers_the_basename_and_reports_positions() {
        let direct = match_path("popup", "src/ui/popup.rs");
        let scattered = match_path("popup", "src/p/o/p/u/p.rs");
        let direct = direct.expect("direct");
        assert_eq!(direct.positions, vec![7, 8, 9, 10, 11]);
        assert!(scattered.is_none_or(|other| other.score < direct.score));
    }

    #[test]
    fn path_match_is_smart_case_and_segment_bound() {
        assert!(match_path("Popup", "src/popup.rs").is_none());
        assert!(match_path("popup", "src/Popup.rs").is_some());
        // Characters of one query segment cannot skip a separator.
        assert!(match_path("sp", "src/popup.rs").is_none());
        assert!(match_path("s/p", "src/popup.rs").is_some());
        assert!(match_path("ab", "a/b").is_none());
        assert!(match_path("a/b", "a/b").is_some());
    }

    #[test]
    fn wide_characters_match_without_panicking() {
        let hit = match_path("日本", "docs/日本語/メモ.md").expect("wide");
        assert_eq!(hit.positions.len(), 2);
        assert!(fuzzy_match("🦀", "crab 🦀 rust").matches);
        assert!(!fuzzy_match("x", "🦀").matches);
    }

    #[test]
    fn path_rank_breaks_ties_by_length() {
        let files = ["a/mod.rs", "mod.rs", "src/model.rs"];
        let hits = rank(&files, "mod", 10, true);
        assert_eq!(files[hits[0].index], "mod.rs");
    }
}
