//! Fast workspace file index, session archive scanner and literal search.

use ignore::{WalkBuilder, WalkState};
use napi_derive::napi;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::UNIX_EPOCH;

const SKIP_DIRS: [&str; 3] = [".git", "node_modules", "target"];
const BINARY_SNIFF_BYTES: usize = 8192;
const MAX_SEARCH_FILE_BYTES: u64 = 8 * 1024 * 1024;

/// A scanned session file.
#[napi(object)]
pub struct FileEntry {
    pub path: String,
    pub size_bytes: i64,
    pub modified_ms: i64,
}

/// A literal search match.
#[napi(object)]
pub struct SearchHit {
    pub path: String,
    pub line: u32,
    pub text: String,
}

fn join_err(e: &impl std::fmt::Display) -> napi::Error {
    napi::Error::from_reason(format!("fs_index task failed: {e}"))
}

fn cap(value: Option<u32>, default: usize) -> usize {
    value.map_or(default, |v| usize::try_from(v).unwrap_or(usize::MAX))
}

fn is_skipped(name: &std::ffi::OsStr) -> bool {
    SKIP_DIRS.iter().any(|s| name == *s)
}

/// Walk `root` in parallel, handing each regular file (no symlink following) to `visit`.
/// Heavy directories are pruned. `visit` runs on worker threads, so results are unordered.
fn walk_parallel<F>(root: &Path, visit: F)
where
    F: Fn(&Path) + Sync,
{
    let walker = WalkBuilder::new(root)
        .standard_filters(false)
        .follow_links(false)
        .filter_entry(|e| e.depth() == 0 || !is_skipped(e.file_name()))
        .build_parallel();
    let visit = &visit;
    walker.run(|| {
        Box::new(move |res| {
            if let Ok(entry) = res
                && entry.depth() > 0
                && entry.file_type().is_some_and(|ft| ft.is_file())
            {
                visit(entry.path());
            }
            WalkState::Continue
        })
    });
}

fn locked<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Collect regular files under `root`, unordered.
fn walk_files(root: &Path) -> Vec<PathBuf> {
    let out = Mutex::new(Vec::new());
    walk_parallel(root, |p| locked(&out).push(p.to_path_buf()));
    out.into_inner().unwrap_or_else(PoisonError::into_inner)
}

fn rel_string(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}

fn list_files(root: &Path, max: usize) -> Vec<String> {
    let mut rels: Vec<String> = walk_files(root)
        .iter()
        .map(|p| rel_string(root, p))
        .collect();
    rels.sort();
    rels.truncate(max);
    rels
}

/// List workspace files as sorted relative paths, capped at `max_entries` (default 20000).
#[napi]
pub async fn list_workspace_files(
    root: String,
    max_entries: Option<u32>,
) -> napi::Result<Vec<String>> {
    let max = cap(max_entries, 20_000);
    napi::tokio::task::spawn_blocking(move || list_files(Path::new(&root), max))
        .await
        .map_err(|e| join_err(&e))
}

fn scan_sessions(dir: &Path, since_ms: Option<i64>, limit: usize) -> Vec<FileEntry> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut found: Vec<FileEntry> = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        let wanted = path.extension().is_some_and(|e| e == "jsonl" || e == "md");
        if !wanted {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        let modified_ms = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .and_then(|d| i64::try_from(d.as_millis()).ok())
            .unwrap_or(0);
        if since_ms.is_some_and(|s| modified_ms < s) {
            continue;
        }
        found.push(FileEntry {
            path: path.to_string_lossy().into_owned(),
            size_bytes: i64::try_from(meta.len()).unwrap_or(i64::MAX),
            modified_ms,
        });
    }
    found.sort_by(|a, b| {
        b.modified_ms
            .cmp(&a.modified_ms)
            .then_with(|| a.path.cmp(&b.path))
    });
    found.truncate(limit);
    found
}

/// Scan `.jsonl`/`.md` files in `dir`, newest first.
#[napi]
pub async fn scan_session_files(
    dir: String,
    since_ms: Option<i64>,
    limit: Option<u32>,
) -> napi::Result<Vec<FileEntry>> {
    let limit = cap(limit, 500);
    napi::tokio::task::spawn_blocking(move || scan_sessions(Path::new(&dir), since_ms, limit))
        .await
        .map_err(|e| join_err(&e))
}

/// Matching `(line, text)` pairs of one file.
type FileHits = (PathBuf, Vec<(u32, String)>);

/// Hits of `needle` in one file, at most `max`; empty for oversize, binary or unreadable files.
fn search_file(path: &Path, needle: &str, max: usize) -> Vec<(u32, String)> {
    let Ok(file) = fs::File::open(path) else {
        return Vec::new();
    };
    let Ok(meta) = file.metadata() else {
        return Vec::new();
    };
    if meta.len() > MAX_SEARCH_FILE_BYTES {
        return Vec::new();
    }
    let mut bytes = Vec::new();
    if file
        .take(MAX_SEARCH_FILE_BYTES)
        .read_to_end(&mut bytes)
        .is_err()
        || bytes.iter().take(BINARY_SNIFF_BYTES).any(|b| *b == 0)
    {
        return Vec::new();
    }
    String::from_utf8_lossy(&bytes)
        .lines()
        .enumerate()
        .filter(|(_, line)| line.contains(needle))
        .take(max)
        .map(|(idx, line)| {
            (
                u32::try_from(idx + 1).unwrap_or(u32::MAX),
                line.chars().take(500).collect(),
            )
        })
        .collect()
}

fn search_literal(root: &Path, needle: &str, max: usize) -> Vec<SearchHit> {
    if needle.is_empty() || max == 0 {
        return Vec::new();
    }
    let found: Mutex<Vec<FileHits>> = Mutex::new(Vec::new());
    walk_parallel(root, |path| {
        let hits = search_file(path, needle, max);
        if !hits.is_empty() {
            locked(&found).push((path.to_path_buf(), hits));
        }
    });
    let mut per_file = found.into_inner().unwrap_or_else(PoisonError::into_inner);
    per_file.sort_by(|a, b| a.0.cmp(&b.0));
    let mut out = Vec::new();
    for (path, hits) in per_file {
        let rel = rel_string(root, &path);
        for (line, text) in hits {
            if out.len() >= max {
                return out;
            }
            out.push(SearchHit {
                path: rel.clone(),
                line,
                text,
            });
        }
    }
    out
}

/// Literal (non-regex) search under `root`, skipping heavy directories and binary files.
#[napi]
pub async fn search_files_literal(
    root: String,
    needle: String,
    max_hits: Option<u32>,
) -> napi::Result<Vec<SearchHit>> {
    let max = cap(max_hits, 500);
    napi::tokio::task::spawn_blocking(move || search_literal(Path::new(&root), &needle, max))
        .await
        .map_err(|e| join_err(&e))
}
