//! The workspace file index for the `@` popup, built off the UI thread (`Effect::IndexFiles`), and the directory
//! listings behind path completion.
//!
//! The index lists files and directories (`dir/` ends in a slash)
//! below the root: gitignore-aware like `git ls-files -co --exclude-standard`, `.git` and `.octocode` never entered,
//! capped at `INDEX_CAP`. It refreshes in the background on the cadence of `file-index.ts` (10 s, 15 s after a
//! query that matched nothing): the store owns the list and its `FilesStatus`, and `Action::RefreshFiles` decides with
//! `refresh_due`; the popup reads them from the store. Path arguments (`argumentKind: "path"`) and Tab completion read one directory with `suggest_paths`
//! (`file-suggestions.ts` `getFileSuggestions`); paths outside the workspace use `walk_scope`.

pub mod slow;

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use ignore::WalkBuilder;

/// Entries the index keeps (`FILE_INDEX_CAP`).
pub const INDEX_CAP: usize = 200_000;
/// A background rebuild starts when the index is older than this (`FILE_INDEX_REFRESH_MS`).
pub const REFRESH_AFTER: Duration = Duration::from_millis(10_000);
/// Directories never entered (`.octocode` is excluded for `@` completion).
const EXCLUDED: [&str; 2] = [".git", ".octocode"];
/// Depth of a walk outside the workspace, and its limits (`file-suggestions.ts`).
const SCOPE_DEPTH: usize = 3;
const SCOPE_MAX_ENTRIES: usize = 500;
const SCOPE_TIMEOUT: Duration = Duration::from_millis(1_500);

/// Entries between two progress reports of a build.
const PROGRESS_EVERY: usize = 500;

/// The index's build state, kept in the store (`store.session.files_status`): the walk itself runs as
/// `Effect::IndexFiles` and reports `FilesProgress` and `FilesIndexed`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct FilesStatus {
    /// When the last finished index arrived; `None` before the first.
    pub built_at: Option<Instant>,
    /// A build (first or refresh) runs now.
    pub building: bool,
    /// Entries seen so far by the build in flight.
    pub count: usize,
}

/// What the index is doing, for the popup's progress row.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IndexStatus {
    /// No index has been delivered yet: the first build runs (or has not started).
    pub first_build: bool,
    /// A build (first or refresh) runs now.
    pub building: bool,
    /// Entries seen so far by the build in flight.
    pub count: usize,
    /// How old the last finished index is; `None` before the first.
    pub age: Option<Duration>,
}

impl FilesStatus {
    /// A build starts.
    pub fn start(&mut self) {
        self.building = true;
        self.count = 0;
    }

    /// The build finished at `now`.
    pub fn built(&mut self, now: Instant) {
        self.building = false;
        self.built_at = Some(now);
    }

    /// The popup's view of the state at `now`.
    pub fn view(&self, now: Instant) -> IndexStatus {
        IndexStatus {
            first_build: self.built_at.is_none(),
            building: self.building,
            count: self.count,
            age: self.built_at.map(|at| now.saturating_duration_since(at)),
        }
    }
}

/// Whether a new build should start at `now`: none runs and the index is older than `REFRESH_AFTER`. A query that
/// matched nothing refreshes on the same age (the miss cadence is never shorter), so it is not a separate input.
/// Before the first index the build the session start asked for is the one to wait for.
pub fn refresh_due(status: &FilesStatus, now: Instant) -> bool {
    if status.building {
        return false;
    }
    let age = status.view(now).age.unwrap_or_default();
    age >= REFRESH_AFTER
}

/// Files and directories under `root` (relative, sorted; directories end in `/`), at most `limit`.
#[cfg(test)]
pub fn index_workspace_files(root: &Path, limit: usize) -> Vec<String> {
    index_workspace_files_with(root, limit, &AtomicBool::new(false), |_| {})
}

/// Files and directories under `root` (relative, sorted; directories end in `/`), at most `limit`, reporting the
/// entries seen so far every few hundred entries. Setting `cancel` stops the walk at the next entry and returns what
/// was found so far (unsorted): the caller is going away and has no use for the list.
pub fn index_workspace_files_with(
    root: &Path,
    limit: usize,
    cancel: &AtomicBool,
    progress: impl FnMut(usize),
) -> Vec<String> {
    build_index(root, limit, cancel, progress)
}

fn excluded(name: &std::ffi::OsStr) -> bool {
    EXCLUDED.iter().any(|dir| name == *dir)
}

fn build_index(
    root: &Path,
    limit: usize,
    cancel: &AtomicBool,
    mut progress: impl FnMut(usize),
) -> Vec<String> {
    let mut entries = Vec::new();
    // `git ls-files -co --exclude-standard` and `fd` both honour the repository's ignore files, `.git/info/exclude`
    // and the global excludes file.
    let walker = WalkBuilder::new(root)
        .hidden(false)
        .require_git(false)
        .git_ignore(true)
        .git_global(true)
        .git_exclude(true)
        .filter_entry(|entry| entry.depth() == 0 || !excluded(entry.file_name()))
        .build();
    for entry in walker.flatten() {
        if cancel.load(Ordering::Relaxed) {
            return entries;
        }
        if entry.depth() == 0 {
            continue;
        }
        let Some(kind) = entry.file_type() else {
            continue;
        };
        let Ok(relative) = entry.path().strip_prefix(root) else {
            continue;
        };
        let Some(path) = relative.to_str() else {
            continue;
        };
        if path.is_empty() || path.chars().any(char::is_control) {
            continue;
        }
        let path = to_display_path(path);
        if kind.is_dir() {
            entries.push(format!("{path}/"));
        } else if kind.is_file() || kind.is_symlink() {
            entries.push(path);
        } else {
            continue;
        }
        if entries.len() % PROGRESS_EVERY == 0 {
            progress(entries.len());
        }
        if entries.len() >= limit {
            break;
        }
    }
    entries.sort();
    entries
}

/// A shallow, non-following walk of a directory outside the workspace: `dir`'s entries (depth 1 for an empty query,
/// else 3), relative to `dir`, directories ending in `/`, at most 500, within 1.5 s.
pub fn walk_scope(dir: &Path, deep: bool) -> Vec<String> {
    let started = Instant::now();
    let walker = WalkBuilder::new(dir)
        .hidden(false)
        .standard_filters(false)
        .follow_links(false)
        .max_depth(Some(if deep { SCOPE_DEPTH } else { 1 }))
        .filter_entry(|entry| entry.depth() == 0 || !excluded(entry.file_name()))
        .build();
    let mut entries = Vec::new();
    for entry in walker.flatten() {
        if entry.depth() == 0 {
            continue;
        }
        if entries.len() >= SCOPE_MAX_ENTRIES || started.elapsed() > SCOPE_TIMEOUT {
            break;
        }
        let Ok(relative) = entry.path().strip_prefix(dir) else {
            continue;
        };
        let Some(path) = relative.to_str() else {
            continue;
        };
        if path.chars().any(char::is_control) {
            continue;
        }
        let path = to_display_path(path);
        if entry.file_type().is_some_and(|kind| kind.is_dir()) {
            entries.push(format!("{path}/"));
        } else {
            entries.push(path);
        }
    }
    entries.sort();
    entries
}

/// `\` as `/` (`toDisplayPath`).
pub fn to_display_path(value: &str) -> String {
    value.replace('\\', "/")
}

/// Whitespace or CJK punctuation: ends an unquoted completion (`autocompleteSeparatorRegex`).
pub fn is_separator(ch: char) -> bool {
    ch.is_whitespace()
        || matches!(
            ch,
            '，' | '．'
                | '：'
                | '；'
                | '！'
                | '？'
                | '（'
                | '）'
                | '［'
                | '］'
                | '｛'
                | '｝'
                | '“'
                | '”'
                | '‘'
                | '’'
                | '…'
                | '—'
                | '\u{3001}'..='\u{3004}'
                | '\u{3008}'..='\u{3011}'
                | '\u{3014}'..='\u{301F}'
                | '\u{3030}'
                | '\u{303D}'
        )
}

/// `@path`, `@"path"`, `"path"` or `path` (`buildCompletionValue`).
pub fn completion_value(path: &str, at_prefix: bool, quoted: bool) -> String {
    let needs_quotes = quoted || path.chars().any(is_separator);
    let at = if at_prefix { "@" } else { "" };
    if needs_quotes {
        format!("{at}\"{path}\"")
    } else {
        format!("{at}{path}")
    }
}

/// One entry of a directory listing, ready to insert.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PathSuggestion {
    pub value: String,
    /// The name, with a trailing `/` for directories.
    pub label: String,
    pub is_dir: bool,
}

fn expand_home(path: &str, home: &str) -> String {
    if let Some(rest) = path.strip_prefix("~/") {
        let joined = join(home, rest);
        if path.ends_with('/') && !joined.ends_with('/') {
            format!("{joined}/")
        } else {
            joined
        }
    } else if path == "~" {
        home.to_string()
    } else {
        path.to_string()
    }
}

/// `path.join` for `/` paths: empty and `.` parts dropped, `..` pops a real part, a leading `..` stays.
fn join(a: &str, b: &str) -> String {
    let absolute = a.starts_with('/');
    let mut parts: Vec<&str> = Vec::new();
    for part in a.split('/').chain(b.split('/')) {
        match part {
            "" | "." => {}
            ".." => {
                if parts.last().is_some_and(|last| *last != "..") {
                    parts.pop();
                } else if !absolute {
                    parts.push("..");
                }
            }
            other => parts.push(other),
        }
    }
    let body = parts.join("/");
    match (absolute, body.is_empty()) {
        (true, _) => format!("/{body}"),
        (false, true) => ".".to_string(),
        (false, false) => body,
    }
}

/// `path.dirname` for `/` paths.
fn dirname(path: &str) -> &str {
    let trimmed = path.trim_end_matches('/');
    match trimmed.rfind('/') {
        None => {
            if path.starts_with('/') {
                "/"
            } else {
                "."
            }
        }
        Some(0) => "/",
        Some(at) => &trimmed[..at],
    }
}

/// `path.basename` for `/` paths.
fn basename(path: &str) -> &str {
    let trimmed = path.trim_end_matches('/');
    trimmed.rsplit('/').next().unwrap_or(trimmed)
}

/// Splits a typed prefix into its raw path, whether it started with `@` and whether it is quoted.
pub fn parse_path_prefix(prefix: &str) -> (&str, bool, bool) {
    if let Some(rest) = prefix.strip_prefix("@\"") {
        (rest, true, true)
    } else if let Some(rest) = prefix.strip_prefix('"') {
        (rest, false, true)
    } else if let Some(rest) = prefix.strip_prefix('@') {
        (rest, true, false)
    } else {
        (prefix, false, false)
    }
}

/// Files and directories matching a path prefix (`getFileSuggestions`): the entries of the prefix's directory whose
/// names start with its last part (case-insensitive), directories first. `base` is the working directory and `home`
/// the home directory (`~`, from `host.meta`; without it a `~` prefix lists nothing). One directory read, at most 5000
/// entries; an unreadable directory lists nothing.
pub fn suggest_paths(base: &Path, home: &str, prefix: &str) -> Vec<PathSuggestion> {
    let (raw, at_prefix, quoted) = parse_path_prefix(prefix);
    if home.is_empty() && (raw == "~" || raw.starts_with("~/")) {
        return Vec::new();
    }
    let expanded = if raw.starts_with('~') {
        expand_home(raw, home)
    } else {
        raw.to_string()
    };
    let base_text = base.to_string_lossy().replace('\\', "/");
    let absolute_like = raw.starts_with('~') || expanded.starts_with('/');
    let is_root = matches!(raw, "" | "./" | "../" | "~" | "~/" | "/");
    let (search_dir, search_prefix) = if is_root || raw.ends_with('/') {
        let dir = if absolute_like {
            expanded.clone()
        } else {
            join(&base_text, &expanded)
        };
        (dir, String::new())
    } else {
        let dir = dirname(&expanded);
        let file = basename(&expanded).to_string();
        let dir = if absolute_like {
            dir.to_string()
        } else {
            join(&base_text, dir)
        };
        (dir, file)
    };
    let Some(entries) = read_directory(&search_dir) else {
        return Vec::new();
    };
    let wanted = search_prefix.to_lowercase();
    let mut out = Vec::new();
    for (name, is_dir) in entries.iter() {
        if !name.to_lowercase().starts_with(&wanted) || name.chars().any(char::is_control) {
            continue;
        }
        let name = name.clone();
        let is_dir = *is_dir;
        let relative = relative_path(raw, &name);
        let relative = to_display_path(&relative);
        let path_value = if is_dir {
            format!("{relative}/")
        } else {
            relative
        };
        out.push(PathSuggestion {
            value: completion_value(&path_value, at_prefix, quoted),
            label: if is_dir { format!("{name}/") } else { name },
            is_dir,
        });
    }
    out.sort_by(|a, b| {
        b.is_dir
            .cmp(&a.is_dir)
            .then_with(|| a.label.to_lowercase().cmp(&b.label.to_lowercase()))
            .then_with(|| a.label.cmp(&b.label))
    });
    out
}

/// A directory's entries: (name, is a directory).
type Listing = std::sync::Arc<Vec<(String, bool)>>;

/// The entries of a directory (name, is a directory; at most 5000), read off the event loop: `None` while a slow
/// read has not landed, and for an unreadable directory.
fn read_directory(dir: &str) -> Option<Listing> {
    static LISTINGS: slow::Shared<Option<Listing>> = std::sync::LazyLock::new(slow::Slow::new);
    let owned = dir.to_owned();
    LISTINGS
        .get_within(dir, slow::WAIT, move || {
            let read = std::fs::read_dir(&owned).ok()?;
            let entries = read
                .flatten()
                .take(5000)
                .map(|entry| {
                    let name = entry.file_name().to_string_lossy().into_owned();
                    let is_dir = entry
                        .file_type()
                        .map(|kind| {
                            kind.is_dir()
                                || (kind.is_symlink()
                                    && std::fs::metadata(entry.path())
                                        .is_ok_and(|meta| meta.is_dir()))
                        })
                        .unwrap_or(false);
                    (name, is_dir)
                })
                .collect();
            Some(std::sync::Arc::new(entries))
        })
        .flatten()
}

/// Whether `path` is a directory; `None` while the answer is not in (a hung mount).
pub fn is_directory(path: &Path) -> Option<bool> {
    static ANSWERS: slow::Shared<bool> = std::sync::LazyLock::new(slow::Slow::new);
    let owned = path.to_path_buf();
    ANSWERS.get_within(&path.to_string_lossy(), slow::WAIT, move || owned.is_dir())
}

/// `walk_scope` off the event loop: `None` while the walk has not landed.
pub fn walk_scope_within(dir: &Path, deep: bool) -> Option<Vec<String>> {
    static WALKS: slow::Shared<Vec<String>> = std::sync::LazyLock::new(slow::Slow::new);
    let owned = dir.to_path_buf();
    WALKS.get_within(
        &format!("{deep}:{}", dir.display()),
        slow::WAIT,
        move || walk_scope(&owned, deep),
    )
}

/// What the completed entry reads as, given the typed prefix.
fn relative_path(display_prefix: &str, name: &str) -> String {
    if display_prefix.ends_with('/') {
        return format!("{display_prefix}{name}");
    }
    if display_prefix.contains('/') || display_prefix.contains('\\') {
        if let Some(home_relative) = display_prefix.strip_prefix("~/") {
            let dir = dirname(home_relative);
            return if dir == "." {
                format!("~/{name}")
            } else {
                format!("~/{}", join(dir, name))
            };
        }
        if display_prefix.starts_with('/') {
            let dir = dirname(display_prefix);
            return if dir == "/" {
                format!("/{name}")
            } else {
                format!("{dir}/{name}")
            };
        }
        let joined = join(dirname(display_prefix), name);
        return if display_prefix.starts_with("./") && !joined.starts_with("./") {
            format!("./{joined}")
        } else {
            joined
        };
    }
    if display_prefix.starts_with('~') {
        format!("~/{name}")
    } else {
        name.to_string()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(name: &str) -> std::path::PathBuf {
        let dir =
            std::env::temp_dir().join(format!("octocode-files-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("scratch dir");
        dir
    }

    fn touch(root: &Path, path: &str) {
        let full = root.join(path);
        if let Some(parent) = full.parent() {
            std::fs::create_dir_all(parent).expect("parent");
        }
        std::fs::write(full, "x").expect("file");
    }

    #[test]
    fn the_index_lists_files_and_directories_and_skips_excluded_ones() {
        let root = scratch("index");
        touch(&root, "src/main.rs");
        touch(&root, "src/ui/popup.rs");
        touch(&root, "README.md");
        touch(&root, ".git/config");
        touch(&root, ".octocode/agent/x.json");
        touch(&root, "ignored/skip.txt");
        std::fs::write(root.join(".gitignore"), "ignored/\n").expect("gitignore");
        let entries = index_workspace_files(&root, INDEX_CAP);
        assert!(entries.contains(&"src/".to_string()));
        assert!(entries.contains(&"src/ui/".to_string()));
        assert!(entries.contains(&"src/ui/popup.rs".to_string()));
        assert!(entries.contains(&".gitignore".to_string()));
        assert!(!entries.iter().any(|path| path.starts_with(".git/")));
        assert!(!entries.iter().any(|path| path.starts_with(".octocode")));
        assert!(!entries.iter().any(|path| path.starts_with("ignored")));
        let mut sorted = entries.clone();
        sorted.sort();
        assert_eq!(entries, sorted);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_cancelled_walk_stops_at_the_next_entry() {
        let root = scratch("cancel");
        for dir in 0..10 {
            for n in 0..300 {
                touch(&root, &format!("d{dir}/f{n}.txt"));
            }
        }
        // 3,010 entries: a walk to the end reports every 500th.
        let reports = std::cell::Cell::new(0usize);
        let whole = index_workspace_files_with(&root, INDEX_CAP, &AtomicBool::new(false), |_| {
            reports.set(reports.get() + 1);
        });
        assert_eq!(whole.len(), 3_010);
        assert_eq!(reports.get(), 6);
        // Cancelled by the first report: nothing past it is visited.
        let cancel = AtomicBool::new(false);
        reports.set(0);
        let cut = index_workspace_files_with(&root, INDEX_CAP, &cancel, |_| {
            reports.set(reports.get() + 1);
            cancel.store(true, Ordering::Relaxed);
        });
        assert_eq!(reports.get(), 1, "the walk stopped after the cancel");
        assert!(cut.len() <= 501, "{}", cut.len());
        // Cancelled before it starts: it does no work.
        let before = index_workspace_files_with(&root, INDEX_CAP, &AtomicBool::new(true), |_| {
            panic!("no progress after a cancel");
        });
        assert!(before.is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn the_index_stops_at_the_cap() {
        let root = scratch("cap");
        for n in 0..20 {
            touch(&root, &format!("f{n}.txt"));
        }
        assert_eq!(index_workspace_files(&root, 5).len(), 5);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn suggestions_list_one_directory_with_directories_first() {
        let root = scratch("suggest");
        touch(&root, "src/main.rs");
        touch(&root, "src/mod.rs");
        touch(&root, "src/ui/a.rs");
        touch(&root, "Makefile");
        let home = root.to_string_lossy().into_owned();
        let all = suggest_paths(&root, &home, "src/");
        let labels: Vec<&str> = all.iter().map(|s| s.label.as_str()).collect();
        assert_eq!(labels, vec!["ui/", "main.rs", "mod.rs"]);
        assert_eq!(all[0].value, "src/ui/");
        let narrowed = suggest_paths(&root, &home, "src/ma");
        assert_eq!(narrowed.len(), 1);
        assert_eq!(narrowed[0].value, "src/main.rs");
        let at = suggest_paths(&root, &home, "@src/u");
        assert_eq!(at[0].value, "@src/ui/");
        let top = suggest_paths(&root, &home, "");
        assert_eq!(top[0].label, "src/");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn suggestions_quote_names_with_spaces_and_expand_home() {
        let root = scratch("quote");
        touch(&root, "my notes.txt");
        let home = root.to_string_lossy().into_owned();
        let list = suggest_paths(&root, &home, "my");
        assert_eq!(list[0].value, "\"my notes.txt\"");
        let from_home = suggest_paths(Path::new("/nonexistent"), &home, "~/my");
        assert_eq!(from_home[0].value, "\"~/my notes.txt\"");
        // Without the host's home directory `~` lists nothing (never the process directory).
        assert!(suggest_paths(&root, "", "~/").is_empty());
        assert!(suggest_paths(&root, "", "~/my").is_empty());
        assert!(suggest_paths(&root, &home, "missing/").is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_scope_walk_is_shallow_unless_asked() {
        let root = scratch("scope");
        touch(&root, "a/b/c/d.txt");
        touch(&root, "top.txt");
        let shallow = walk_scope(&root, false);
        assert_eq!(shallow, vec!["a/".to_string(), "top.txt".to_string()]);
        let deep = walk_scope(&root, true);
        assert!(deep.contains(&"a/b/c/".to_string()));
        assert!(!deep.contains(&"a/b/c/d.txt".to_string()));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn path_helpers_follow_node_semantics() {
        assert_eq!(join("/w", "../x"), "/x");
        assert_eq!(join("a", "b/./c"), "a/b/c");
        assert_eq!(join("..", "x"), "../x");
        assert_eq!(dirname("a"), ".");
        assert_eq!(dirname("/a"), "/");
        assert_eq!(dirname("a/b"), "a");
        assert_eq!(basename("a/b/"), "b");
        assert_eq!(completion_value("a b", true, false), "@\"a b\"");
        assert_eq!(completion_value("a", false, true), "\"a\"");
        assert!(is_separator('，'));
        assert!(!is_separator('日'));
    }
}
