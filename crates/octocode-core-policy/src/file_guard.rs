//! Per-agent isolated `FileGuard` matching `packages/coding-agent/src/octocode/files/tool/guard.ts`.

use hex::encode as hex_encode;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::UNIX_EPOCH;

/// 1-based inclusive line span (`from..=to`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct LineRange {
    pub from: usize,
    pub to: usize,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct KnownContent {
    pub sha256: String,
    pub size: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FileMutationMode {
    Edit,
    Write,
    Delete,
}

#[derive(Clone, Debug)]
struct FileSnapshot {
    mtime_ns: u128,
    size: u64,
    sha256: Option<String>,
    partial: bool,
    lines: Vec<LineRange>,
}

/// Outcome of `FileGuard::inspect_mutation`.
#[derive(Clone, Debug)]
pub struct MutationInspection {
    pub canonical_path: PathBuf,
    pub exists: bool,
    pub current_bytes: Option<Vec<u8>>,
    pub stale: bool,
    pub unread: bool,
}

/// Compute SHA-256 hex digest of `bytes`.
#[must_use]
pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex_encode(hasher.finalize())
}

/// Count 1-based lines in `bytes` (matches TypeScript `lineCount`).
#[must_use]
pub fn line_count(bytes: &[u8]) -> usize {
    if bytes.is_empty() {
        return 0;
    }
    let newlines = bytes.iter().filter(|&&b| b == b'\n').count();
    if bytes.last() == Some(&b'\n') {
        newlines
    } else {
        newlines.saturating_add(1)
    }
}

/// Merge existing 1-based inclusive line ranges with an optional extra range.
#[must_use]
pub fn merge_ranges(existing: &[LineRange], extra: Option<LineRange>) -> Vec<LineRange> {
    let mut sorted: Vec<LineRange> = existing
        .iter()
        .copied()
        .chain(extra)
        .filter(|r| r.from >= 1 && r.to >= r.from)
        .collect();
    sorted.sort_by_key(|r| (r.from, r.to));
    let mut merged: Vec<LineRange> = Vec::with_capacity(sorted.len());
    for range in sorted {
        if let Some(last) = merged.last_mut()
            && range.from <= last.to.saturating_add(1)
        {
            last.to = last.to.max(range.to);
            continue;
        }
        merged.push(range);
    }
    merged
}

/// First 1-based line in `1..=total_lines` not covered by `ranges`, or `None` when completely covered.
#[must_use]
pub fn first_gap(ranges: &[LineRange], total_lines: usize) -> Option<usize> {
    if total_lines == 0 {
        return None;
    }
    let mut cursor = 1_usize;
    for range in merge_ranges(ranges, None) {
        if range.from > cursor {
            return Some(cursor);
        }
        cursor = cursor.max(range.to.saturating_add(1));
        if cursor > total_lines {
            return None;
        }
    }
    (cursor <= total_lines).then_some(cursor)
}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(out.components().next_back(), Some(Component::Normal(_))) {
                    out.pop();
                } else if !matches!(
                    out.components().next_back(),
                    Some(Component::RootDir | Component::Prefix(_))
                ) {
                    out.push(comp.as_os_str());
                }
            }
            Component::RootDir | Component::Prefix(_) | Component::Normal(_) => {
                out.push(comp.as_os_str());
            }
        }
    }
    out
}

/// Resolve a path against `cwd`, canonicalizing existing parent prefixes so symlinks
/// (such as macOS `/var -> /private/var`) map to a single canonical key.
#[must_use]
pub fn canonicalize_tool_path(cwd: &Path, raw: &Path) -> PathBuf {
    let joined = if raw.is_absolute() {
        raw.to_path_buf()
    } else {
        cwd.join(raw)
    };
    if let Ok(real) = fs::canonicalize(&joined) {
        return real;
    }
    let cleaned = normalize_lexical(&joined);
    if let Ok(real) = fs::canonicalize(&cleaned) {
        return real;
    }
    let mut tail = Vec::new();
    let mut cur: &Path = &cleaned;
    while let Some(name) = cur.file_name() {
        tail.push(name.to_os_string());
        let Some(parent) = cur.parent() else {
            break;
        };
        if let Ok(real_parent) = fs::canonicalize(parent) {
            let mut out = real_parent;
            for part in tail.into_iter().rev() {
                out.push(part);
            }
            return out;
        }
        cur = parent;
    }
    cleaned
}

fn stat_snapshot(path: &Path) -> Option<(u128, u64)> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() {
        return None;
    }
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_nanos());
    Some((mtime_ns, meta.len()))
}

fn protected_file_refusal(canonical_target: &Path, display: &str) -> Option<String> {
    let file_name = canonical_target.file_name().and_then(|n| n.to_str())?;
    if file_name.eq_ignore_ascii_case("MEMORY.md") {
        return Some(format!(
            "{display} is a curated memory index managed exclusively by the `memory` tool and cannot be edited directly."
        ));
    }
    None
}

/// Validate that every `(old_text, replace_all)` anchor matches `content` cleanly.
pub fn validate_edit_anchors(
    display: &str,
    edits: &[(String, bool)],
    content: &str,
    reader_name: &str,
    unread: bool,
) -> Result<(), String> {
    let normalized = content.replace("\r\n", "\n");
    for (idx, (old_text, replace_all)) in edits.iter().enumerate() {
        let anchor = old_text.replace("\r\n", "\n");
        let count = if anchor.is_empty() {
            0
        } else {
            normalized.matches(&anchor).count()
        };
        let valid = if *replace_all { count > 0 } else { count == 1 };
        if valid {
            continue;
        }
        if unread {
            let detail = if count == 0 {
                "was not found in it".to_owned()
            } else {
                format!("matches it {count} times")
            };
            return Err(format!(
                "{display} already exists and was not read in this session. Read it first with `{reader_name}`. edits[{idx}] oldText {detail}, so the edit was not applied."
            ));
        }
        let preview: String = old_text.chars().take(60).collect();
        let detail = if count == 0 {
            "is no longer in it".to_owned()
        } else {
            format!("now matches {count} times")
        };
        return Err(format!(
            "{display} changed on disk since you last read it and edits[{idx}] ({preview:?}) {detail}. Read it again with `{reader_name}` before editing it."
        ));
    }
    Ok(())
}

/// Isolated per-agent file read/mutation guard (`< 4 KiB` footprint per active run).
#[derive(Clone, Debug)]
pub struct FileGuard {
    cwd: PathBuf,
    reader_name: String,
    allowed_write_roots: Vec<PathBuf>,
    seen: BTreeMap<PathBuf, FileSnapshot>,
    changed: BTreeSet<PathBuf>,
    reread: BTreeSet<PathBuf>,
}

impl FileGuard {
    #[must_use]
    pub fn new(cwd: impl Into<PathBuf>) -> Self {
        let raw_cwd = cwd.into();
        let resolved_cwd = fs::canonicalize(&raw_cwd).unwrap_or(raw_cwd);
        Self {
            cwd: resolved_cwd,
            reader_name: "read".to_owned(),
            allowed_write_roots: Vec::new(),
            seen: BTreeMap::new(),
            changed: BTreeSet::new(),
            reread: BTreeSet::new(),
        }
    }

    pub fn set_allowed_write_roots<I, P>(&mut self, roots: I)
    where
        I: IntoIterator<Item = P>,
        P: AsRef<Path>,
    {
        self.allowed_write_roots = roots
            .into_iter()
            .map(|root| canonicalize_tool_path(&self.cwd, root.as_ref()))
            .collect();
    }

    #[must_use]
    pub fn with_allowed_write_roots<I, P>(mut self, roots: I) -> Self
    where
        I: IntoIterator<Item = P>,
        P: AsRef<Path>,
    {
        self.set_allowed_write_roots(roots);
        self
    }

    #[must_use]
    pub fn allowed_write_roots(&self) -> &[PathBuf] {
        &self.allowed_write_roots
    }

    pub fn set_reader_name(&mut self, name: impl Into<String>) {
        self.reader_name = name.into();
    }

    #[must_use]
    pub fn cwd(&self) -> &Path {
        &self.cwd
    }

    #[must_use]
    pub fn reader_name(&self) -> &str {
        &self.reader_name
    }

    /// Record a file read on this agent's private `FileGuard` only.
    pub fn record_read(
        &mut self,
        path: &Path,
        known: Option<KnownContent>,
        partial: bool,
        lines: Option<LineRange>,
    ) {
        let real = canonicalize_tool_path(&self.cwd, path);
        self.reread.remove(&real);
        let was_stale = self.changed.remove(&real);
        let Some((mtime_ns, size)) = stat_snapshot(&real) else {
            self.seen.remove(&real);
            return;
        };
        let same_as_prev = !was_stale
            && self
                .seen
                .get(&real)
                .is_some_and(|prev| prev.mtime_ns == mtime_ns && prev.size == size);
        if partial && same_as_prev && self.seen.get(&real).is_some_and(|prev| !prev.partial) {
            return;
        }
        let merged_lines = if partial {
            let base = if same_as_prev {
                self.seen
                    .get(&real)
                    .map_or(&[][..], |prev| prev.lines.as_slice())
            } else {
                &[]
            };
            merge_ranges(base, lines)
        } else {
            Vec::new()
        };
        let sha256 = known
            .filter(|k| k.size == size)
            .map(|k| k.sha256)
            .or_else(|| {
                same_as_prev
                    .then(|| self.seen.get(&real).and_then(|p| p.sha256.clone()))
                    .flatten()
            });
        self.seen.insert(
            real,
            FileSnapshot {
                mtime_ns,
                size,
                sha256,
                partial,
                lines: merged_lines,
            },
        );
    }

    /// Record an applied edit on this agent's private `FileGuard`.
    pub fn record_edit(
        &mut self,
        path: &Path,
        known: Option<KnownContent>,
        line_delta: Option<isize>,
    ) {
        let real = canonicalize_tool_path(&self.cwd, path);
        let prev = self.seen.get(&real).cloned();
        self.record_read(&real, known, false, None);
        if let Some(ref before) = prev
            && !before.partial
        {
            return;
        }
        if let Some(now) = self.seen.get_mut(&real) {
            now.partial = true;
            now.lines = if line_delta == Some(0) {
                prev.map_or_else(Vec::new, |p| p.lines)
            } else {
                Vec::new()
            };
        }
    }

    /// Forget a file (e.g. after delete or rewind) so any later overwrite requires reading again if recreated.
    pub fn forget(&mut self, path: &Path) {
        let real = canonicalize_tool_path(&self.cwd, path);
        self.seen.remove(&real);
        self.changed.remove(&real);
        self.reread.remove(&real);
    }

    /// Record an atomic move/rename (`*** Move to:`) from `source` to `dest`, updating `FileGuard` state for both paths.
    pub fn record_move(
        &mut self,
        source: &Path,
        dest: &Path,
        known: Option<KnownContent>,
        line_delta: Option<isize>,
    ) {
        let real_src = canonicalize_tool_path(&self.cwd, source);
        let real_dest = canonicalize_tool_path(&self.cwd, dest);
        if real_src == real_dest {
            self.record_edit(&real_dest, known, line_delta);
            return;
        }
        let prev = self.seen.get(&real_src).cloned();
        self.forget(&real_src);
        self.record_read(&real_dest, known, false, None);
        if let Some(before) = prev
            && before.partial
            && let Some(now) = self.seen.get_mut(&real_dest)
        {
            now.partial = true;
            now.lines = if line_delta == Some(0) {
                before.lines
            } else {
                Vec::new()
            };
        }
    }

    /// Require a fresh read after context compaction dropped the prior read.
    pub fn mark_dropped_from_context(&mut self, path: &Path) {
        let real = canonicalize_tool_path(&self.cwd, path);
        self.seen.remove(&real);
        self.changed.remove(&real);
        self.reread.insert(real);
    }

    /// Inspect and validate a `Write` / `Edit` / `Delete` mutation before touching disk.
    pub fn inspect_mutation(
        &self,
        path: &Path,
        mode: FileMutationMode,
        display: &str,
    ) -> Result<MutationInspection, String> {
        let real = canonicalize_tool_path(&self.cwd, path);
        if !self.allowed_write_roots.is_empty()
            && !self
                .allowed_write_roots
                .iter()
                .any(|root| real.starts_with(root))
        {
            return Err(format!(
                "Refused write outside isolated worktree root: {display} resolves to {}",
                real.display()
            ));
        }
        if let Some(refusal) = protected_file_refusal(&real, display) {
            return Err(refusal);
        }
        let Some((mtime_ns, size)) = stat_snapshot(&real) else {
            return match mode {
                FileMutationMode::Write => Ok(MutationInspection {
                    canonical_path: real,
                    exists: false,
                    current_bytes: None,
                    stale: false,
                    unread: false,
                }),
                FileMutationMode::Edit | FileMutationMode::Delete => {
                    Err(format!("{display} does not exist."))
                }
            };
        };

        if self.reread.contains(&real) {
            return Err(format!(
                "{display}: your earlier read of it is no longer in your context. Read it again with `{}` first.",
                self.reader_name
            ));
        }

        let bytes = fs::read(&real)
            .map_err(|err| format!("Failed to read {display} for verification: {err}"))?;
        if mode == FileMutationMode::Edit && std::str::from_utf8(&bytes).is_err() {
            return Err(format!(
                "{display} is not valid UTF-8, and an edit would corrupt non-UTF-8 bytes. Replace it whole with a write."
            ));
        }
        let current_sha = sha256_hex(&bytes);

        let Some(seen) = self.seen.get(&real) else {
            return match mode {
                FileMutationMode::Edit => Ok(MutationInspection {
                    canonical_path: real,
                    exists: true,
                    current_bytes: Some(bytes),
                    stale: true,
                    unread: true,
                }),
                FileMutationMode::Write | FileMutationMode::Delete => Err(format!(
                    "{display} already exists and was not read in this session. Read it first with `{}`.",
                    self.reader_name
                )),
            };
        };

        let disk_changed = self.changed.contains(&real)
            || seen.size != size
            || seen.sha256.as_deref().is_some_and(|s| s != current_sha)
            || (seen.sha256.is_none() && seen.mtime_ns != mtime_ns);

        if disk_changed && mode != FileMutationMode::Edit {
            return Err(format!(
                "{display} changed on disk since you last read it. Read it again with `{}` before modifying it.",
                self.reader_name
            ));
        }

        if mode == FileMutationMode::Write && seen.partial {
            let total = line_count(&bytes);
            if let Some(gap) = first_gap(&seen.lines, total) {
                return Err(format!(
                    "{display}: a write replaces the whole file, but lines {gap}-{total} have not been read yet. Read the rest with `{}` or use an edit.",
                    self.reader_name
                ));
            }
        }

        Ok(MutationInspection {
            canonical_path: real,
            exists: true,
            current_bytes: Some(bytes),
            stale: disk_changed,
            unread: false,
        })
    }
}
