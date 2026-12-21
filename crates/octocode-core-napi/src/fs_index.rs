//! Fast workspace file index, session archive scanner and literal search.

use ignore::{WalkBuilder, WalkState};
use napi_derive::napi;
use std::cell::RefCell;
use std::collections::BinaryHeap;
use std::fs;
use std::io::Read;
use std::path::Path;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::UNIX_EPOCH;

const ALWAYS_SKIP: [&str; 2] = [".git", "node_modules"];
const BINARY_SNIFF_BYTES: usize = 8192;
const MAX_SEARCH_FILE_BYTES: u64 = 8 * 1024 * 1024;
const RETAINED_READ_BUF_CAP: usize = 256 * 1024;

thread_local! {
    static SEARCH_READ_BUF: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) };
}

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

fn should_skip_entry(entry: &ignore::DirEntry) -> bool {
    if entry.depth() == 0 {
        return false;
    }
    let name = entry.file_name();
    if ALWAYS_SKIP.iter().any(|s| name == *s) {
        return true;
    }
    if name == "target" && entry.file_type().is_some_and(|ft| ft.is_dir()) {
        return entry
            .path()
            .parent()
            .is_some_and(|parent| parent.join("Cargo.toml").is_file());
    }
    false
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
        .filter_entry(|e| !should_skip_entry(e))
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
#[cfg(test)]
fn walk_files(root: &Path) -> Vec<std::path::PathBuf> {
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

/// The `cap` smallest items offered, kept in a max-heap so it never holds more than `cap`.
struct SmallestK<T: Ord> {
    heap: BinaryHeap<T>,
    cap: usize,
}

impl<T: Ord> SmallestK<T> {
    fn new(cap: usize) -> Self {
        Self {
            heap: BinaryHeap::with_capacity(cap.min(4096)),
            cap,
        }
    }

    fn offer(&mut self, item: T) {
        if self.heap.len() < self.cap {
            self.heap.push(item);
        } else if let Some(mut largest) = self.heap.peek_mut()
            && item < *largest
        {
            *largest = item;
        }
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.heap.len()
    }

    fn into_sorted(self) -> Vec<T> {
        self.heap.into_sorted_vec()
    }
}

/// The first `max` relative paths in lexical order. Every eligible path is visited, but only `max` are retained.
fn list_files(root: &Path, max: usize) -> Vec<String> {
    let keep = Mutex::new(SmallestK::new(max));
    walk_parallel(root, |p| locked(&keep).offer(rel_string(root, p)));
    keep.into_inner()
        .unwrap_or_else(PoisonError::into_inner)
        .into_sorted()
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

/// Matching `(line, text)` pairs of one file, ordered lexicographically by relative path.
#[derive(Eq, PartialEq)]
struct FileHits {
    rel: String,
    hits: Vec<(u32, String)>,
}

impl Ord for FileHits {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        self.rel.cmp(&other.rel)
    }
}

impl PartialOrd for FileHits {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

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
    SEARCH_READ_BUF.with(|cell| {
        let mut bytes = cell.borrow_mut();
        bytes.clear();
        let out = if file
            .take(MAX_SEARCH_FILE_BYTES)
            .read_to_end(&mut bytes)
            .is_err()
            || bytes.iter().take(BINARY_SNIFF_BYTES).any(|b| *b == 0)
        {
            Vec::new()
        } else {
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
        };
        if bytes.capacity() > RETAINED_READ_BUF_CAP {
            bytes.clear();
            bytes.shrink_to(RETAINED_READ_BUF_CAP);
        }
        out
    })
}

fn search_literal(root: &Path, needle: &str, max: usize) -> Vec<SearchHit> {
    if needle.is_empty() || max == 0 {
        return Vec::new();
    }
    // At least 1 hit per matching file => the lexicographically first `max` matching files suffice for `max` total hits.
    let keep: Mutex<SmallestK<FileHits>> = Mutex::new(SmallestK::new(max));
    walk_parallel(root, |path| {
        let rel = rel_string(root, path);
        {
            let guard = locked(&keep);
            if guard.heap.len() >= guard.cap
                && guard
                    .heap
                    .peek()
                    .is_some_and(|worst| rel.as_str() >= worst.rel.as_str())
            {
                return;
            }
        }
        let hits = search_file(path, needle, max);
        if !hits.is_empty() {
            locked(&keep).offer(FileHits { rel, hits });
        }
    });
    let per_file = keep
        .into_inner()
        .unwrap_or_else(PoisonError::into_inner)
        .into_sorted();
    let mut out = Vec::with_capacity(max.min(per_file.len()));
    for FileHits { rel, hits } in per_file {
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

#[cfg(test)]
mod tests {
    use super::{SmallestK, list_files, walk_files};
    use std::path::Path;

    fn tree(files: usize) -> tempfile::TempDir {
        let dir = tempfile::tempdir().unwrap();
        for i in 0..files {
            let sub = dir
                .path()
                .join(format!("d{}", i % 7))
                .join(format!("e{}", i % 3));
            std::fs::create_dir_all(&sub).unwrap();
            std::fs::write(sub.join(format!("f{i:04}.txt")), b"x").unwrap();
        }
        std::fs::create_dir_all(dir.path().join("node_modules")).unwrap();
        std::fs::write(dir.path().join("node_modules/skip.js"), b"x").unwrap();
        dir
    }

    /// The listing before it was bounded: every path, sorted, then cut.
    fn reference(root: &Path, max: usize) -> Vec<String> {
        let mut all: Vec<String> = walk_files(root)
            .iter()
            .map(|p| super::rel_string(root, p))
            .collect();
        all.sort();
        all.truncate(max);
        all
    }

    #[test]
    fn a_capped_listing_is_the_ordered_prefix_of_the_full_one() {
        let dir = tree(400);
        for max in [0, 1, 10, 399, 400, 20_000] {
            assert_eq!(
                list_files(dir.path(), max),
                reference(dir.path(), max),
                "cap {max}"
            );
        }
        assert!(
            !list_files(dir.path(), 20_000)
                .iter()
                .any(|p| p.contains("node_modules"))
        );
    }

    #[test]
    fn smallest_k_never_holds_more_than_its_cap() {
        let mut keep = SmallestK::new(5);
        for i in (0..1000).rev() {
            keep.offer(format!("{i:04}"));
            assert!(keep.len() <= 5);
        }
        assert_eq!(keep.into_sorted(), ["0000", "0001", "0002", "0003", "0004"]);
        let mut none = SmallestK::new(0);
        none.offer("a".to_owned());
        assert!(none.into_sorted().is_empty());
    }

    #[test]
    fn prunes_cargo_target_dir_but_keeps_nested_source_target_paths() {
        let dir = tempfile::tempdir().unwrap();
        let write = |rel: &str, body: &str| {
            let full = dir.path().join(rel);
            if let Some(parent) = full.parent() {
                std::fs::create_dir_all(parent).unwrap();
            }
            std::fs::write(full, body).unwrap();
        };
        write("Cargo.toml", "[package]\nname = \"root\"\n");
        write("target/debug/root_bin", "needle in root cargo target\n");
        write("crates/sub/Cargo.toml", "[package]\nname = \"sub\"\n");
        write(
            "crates/sub/target/debug/sub_lib",
            "needle in sub cargo target\n",
        );
        write("src/target/mod.rs", "pub fn needle() {}\n");
        write("docs/target", "needle in file named target\n");

        let listed = list_files(dir.path(), 100);
        assert_eq!(
            listed,
            [
                "Cargo.toml",
                "crates/sub/Cargo.toml",
                "docs/target",
                "src/target/mod.rs",
            ]
        );

        let hits = super::search_literal(dir.path(), "needle", 100);
        let hit_paths: Vec<&str> = hits.iter().map(|h| h.path.as_str()).collect();
        assert_eq!(hit_paths, ["docs/target", "src/target/mod.rs"]);
    }
}
