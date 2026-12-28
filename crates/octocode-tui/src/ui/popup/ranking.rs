//! One bounded ranking job per popup. The editor always remains the source of the latest query.
//! An obsolete job yields between candidate chunks and wakes the loop to pick up the current one.

use super::*;
use std::ops::Range;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, TryRecvError};

/// Keep small lists synchronous. Broad matches allocate alignment matrices and can stall a frame.
const INLINE_LIMIT: usize = 1024;
type Hits = (Vec<usize>, Narrow);

#[derive(Debug, Clone)]
pub(super) struct RankQuery {
    pub(super) source: Arc<Vec<String>>,
    pub(super) range: Range<usize>,
    pub(super) strip: usize,
    pub(super) query: String,
}

impl RankQuery {
    fn same(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.source, &other.source)
            && self.range == other.range
            && self.strip == other.strip
            && self.query == other.query
    }

    pub(super) fn entry(&self, index: usize) -> Option<(&str, bool)> {
        let full = self
            .source
            .get(self.range.start + index)?
            .get(self.strip..)?;
        let path = full.trim_end_matches('/');
        (!path.is_empty()).then_some((path, full.ends_with('/')))
    }

    fn rank(&self, previous: &Narrow, cancelled: &AtomicBool) -> Option<Hits> {
        let count = self.range.len();
        let query = self.query.as_str();
        let entry = |i| self.entry(i);
        let mut ranked: Vec<usize> = Vec::new();
        if query.is_empty() {
            let mut top = Vec::new();
            for index in 0..count {
                if index % 128 == 0 && cancelled.load(Ordering::Relaxed) {
                    return None;
                }
                if let Some((path, dir)) = entry(index)
                    && !path.contains('/')
                {
                    top.push((index, path, dir, path.to_lowercase()));
                }
            }
            if top.is_empty() && count > 0 {
                for index in 0..count {
                    if index % 128 == 0 && cancelled.load(Ordering::Relaxed) {
                        return None;
                    }
                    if let Some((path, dir)) = entry(index) {
                        top.push((index, path, dir, path.to_lowercase()));
                    }
                }
            }
            let compare = |a: &(usize, &str, bool, String), b: &(usize, &str, bool, String)| {
                b.2.cmp(&a.2)
                    .then_with(|| a.3.cmp(&b.3))
                    .then_with(|| a.1.cmp(b.1))
            };
            if top.len() > MAX_PATH_SUGGESTIONS {
                top.select_nth_unstable_by(MAX_PATH_SUGGESTIONS - 1, compare);
                top.truncate(MAX_PATH_SUGGESTIONS);
            }
            top.sort_by(compare);
            ranked.extend(top.into_iter().map(|(index, ..)| index));
            Some((ranked, Narrow::default()))
        } else {
            let span = (self.range.start, self.range.end);
            let narrowed = previous
                .source
                .as_ref()
                .is_some_and(|source| Arc::ptr_eq(source, &self.source))
                && previous.range == span
                && previous.strip == self.strip
                && !previous.query.is_empty()
                && query.starts_with(&previous.query);
            let candidate_count = if narrowed {
                previous.matched.len()
            } else {
                count
            };
            let case_sensitive = query != query.to_lowercase();
            let wanted: Vec<char> = if case_sensitive {
                query.chars().collect()
            } else {
                query.to_lowercase().chars().collect()
            };
            let mut matcher = PathMatcher::default();
            let mut matched = Vec::new();
            let mut scored: Vec<(usize, f64, bool, usize)> = Vec::new();
            for at in 0..candidate_count {
                if at % 128 == 0 && cancelled.load(Ordering::Relaxed) {
                    return None;
                }
                let index = if narrowed { previous.matched[at] } else { at };
                let Some((path, dir)) = entry(index) else {
                    continue;
                };
                if !contains_subsequence(path, &wanted, case_sensitive) {
                    continue;
                }
                let Some(hit) = matcher.match_path(query, path) else {
                    continue;
                };
                matched.push(index);
                // `path.length` counts UTF-16 units.
                let length = path.chars().map(char::len_utf16).sum::<usize>();
                scored.push((index, hit.score, dir, length));
            }
            // `compareRanked`: higher score, then directories, shorter paths, then by name. Paths are unique, so the
            // order is total and only the best 50 need sorting (`insertTop`).
            let compare = |a: &(usize, f64, bool, usize), b: &(usize, f64, bool, usize)| {
                b.1.total_cmp(&a.1)
                    .then_with(|| b.2.cmp(&a.2))
                    .then_with(|| a.3.cmp(&b.3))
                    .then_with(|| entry(a.0).map(|e| e.0).cmp(&entry(b.0).map(|e| e.0)))
            };
            if scored.len() > MAX_PATH_SUGGESTIONS {
                scored.select_nth_unstable_by(MAX_PATH_SUGGESTIONS - 1, compare);
                scored.truncate(MAX_PATH_SUGGESTIONS);
            }
            scored.sort_by(compare);
            ranked.extend(scored.iter().map(|hit| hit.0));
            Some((
                ranked,
                Narrow {
                    source: Some(self.source.clone()),
                    strip: self.strip,
                    range: span,
                    query: query.to_string(),
                    matched: Arc::new(matched),
                },
            ))
        }
    }
}

#[derive(Debug)]
struct Running {
    input: RankQuery,
    cancelled: Arc<AtomicBool>,
    results: Receiver<Option<Hits>>,
}

#[derive(Debug)]
pub(super) enum RankStatus {
    Pending,
    Failed,
}

#[derive(Debug, Default)]
pub(super) struct Ranking {
    running: Option<Running>,
    ready: Option<(RankQuery, Vec<usize>)>,
}

impl Ranking {
    pub(super) fn cancel(&mut self) {
        if let Some(job) = &self.running {
            job.cancelled.store(true, Ordering::Relaxed);
        }
        self.ready = None;
    }

    pub(super) fn get(
        &mut self,
        input: &RankQuery,
        narrow: &mut Narrow,
    ) -> Result<Vec<usize>, RankStatus> {
        if let Some((key, rows)) = &self.ready
            && key.same(input)
        {
            return Ok(rows.clone());
        }
        self.ready = None;
        if let Some(job) = &self.running {
            let same = job.input.same(input);
            if !same {
                job.cancelled.store(true, Ordering::Relaxed);
            }
            match job.results.try_recv() {
                Ok(Some((rows, next))) if same => {
                    self.running = None;
                    *narrow = next;
                    self.ready = Some((input.clone(), rows.clone()));
                    return Ok(rows);
                }
                Err(TryRecvError::Empty)
                    if !input.query.is_empty() && input.range.len() > INLINE_LIMIT =>
                {
                    return Err(RankStatus::Pending);
                }
                Err(TryRecvError::Empty) => {}
                Err(TryRecvError::Disconnected) if same => {
                    self.running = None;
                    return Err(RankStatus::Failed);
                }
                _ => self.running = None,
            }
        }
        if input.query.is_empty() || input.range.len() <= INLINE_LIMIT {
            let (rows, next) = input
                .rank(narrow, &AtomicBool::new(false))
                .ok_or(RankStatus::Failed)?;
            *narrow = next;
            return Ok(rows);
        }
        let cancelled = Arc::new(AtomicBool::new(false));
        let stop = cancelled.clone();
        let query = input.clone();
        let previous = narrow.clone();
        let (tx, results) = mpsc::sync_channel(1);
        std::thread::Builder::new()
            .name("octocode-file-match".into())
            .spawn(move || {
                let hits = query.rank(&previous, &stop);
                if tx.send(hits).is_ok() {
                    files::slow::notify_landed();
                }
            })
            .map_err(|_| RankStatus::Failed)?;
        self.running = Some(Running {
            input: input.clone(),
            cancelled,
            results,
        });
        Err(RankStatus::Pending)
    }
}

impl Drop for Ranking {
    fn drop(&mut self) {
        self.cancel();
    }
}
