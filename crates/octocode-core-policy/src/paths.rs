//! Path resolution exactly as the TypeScript host does it, so a decision that depends on where a path lands is the same
//! on both sides. The order of operations is the contract (`packages/common/src/canonical-path.ts`,
//! `packages/common/src/paths.ts`, `permission/file-access.ts` `shellPath`):
//!
//! 1. `resolve_tool_path`: normalise unicode spaces, strip one leading `@`, expand `~` and `~/`, decode `file://`, then
//!    resolve against the working directory lexically (`..` collapses, as `path.resolve` does). The file tools use it.
//! 2. `shell_path`: a word that spells `..` stays unresolved, because the shell follows the symlink before the `..` that
//!    comes after it; anything else (and any `~` word) goes through `resolve_tool_path`.
//! 3. `canonical_path`: a path with `..` is walked from the root so each `..` applies after the links before it are
//!    followed; the realpath of the deepest existing ancestor is joined with the rest; a dangling symlink on the way is
//!    followed to where a write through it would land; a link loop stops after 40 hops. Never a lexical collapse of
//!    `link/../x` first: that is a different file.
//! 4. `is_within`: a lexical containment test on resolved paths.

use std::ffi::OsString;
use std::fs;
use std::path::{Component, MAIN_SEPARATOR, Path, PathBuf};

const MAX_HOPS: u32 = 40;

/// The home folder a `~` expands from: `HOME`, else `USERPROFILE` (`os.homedir()` on the platforms that set them).
#[must_use]
pub fn home_dir() -> PathBuf {
    ["HOME", "USERPROFILE"]
        .iter()
        .find_map(|name| std::env::var_os(name).filter(|value| !value.is_empty()))
        .map(PathBuf::from)
        .unwrap_or_default()
}

/// A unicode space the file tools read as an ASCII one (`UNICODE_SPACES` in `packages/common/src/paths.ts`).
fn is_unicode_space(c: char) -> bool {
    matches!(
        c,
        '\u{00A0}' | '\u{2000}'..='\u{200A}' | '\u{202F}' | '\u{205F}' | '\u{3000}'
    )
}

/// Whether some segment, split on `/` and `\`, is `..` (`PARENT_SEGMENT` in `canonical-path.ts`).
#[must_use]
pub fn has_parent_segment(path: &str) -> bool {
    path.split(['/', '\\']).any(|segment| segment == "..")
}

fn current_dir() -> PathBuf {
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from(std::path::MAIN_SEPARATOR_STR))
}

/// `path.resolve(base, rel)`: `rel` when absolute, else joined to `base`, with `.`, `..` and repeated separators collapsed.
fn resolve(base: &Path, rel: &Path) -> PathBuf {
    let joined = if rel.is_absolute() {
        rel.to_path_buf()
    } else if base.is_absolute() {
        base.join(rel)
    } else {
        current_dir().join(base).join(rel)
    };
    let mut out = PathBuf::new();
    for component in joined.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if matches!(out.components().next_back(), Some(Component::Normal(_))) {
                    out.pop();
                }
            }
            Component::RootDir | Component::Prefix(_) | Component::Normal(_) => {
                out.push(component.as_os_str());
            }
        }
    }
    out
}

/// `path.join(dir, rel)` for an absolute `dir`: joined, with `.`, `..` and repeated separators collapsed.
pub(crate) fn join(dir: &Path, rel: &str) -> PathBuf {
    resolve(dir, Path::new(rel))
}

fn dirname(path: &Path) -> PathBuf {
    path.parent().unwrap_or(path).to_path_buf()
}

/// Whether the file tool's patch accepts `value` as a path (`validatePatchPath`): a local path as spelled, with no
/// surrounding whitespace, newline or NUL, no `~` form or URI or drive prefix, and none of the spellings the tools
/// normalise (an `@` prefix, a unicode space). A patch with any other path is not applied at all.
#[must_use]
pub fn is_patch_path(value: &str, home: &Path) -> bool {
    let scheme = value.split_once(':').is_some_and(|(name, _)| {
        name.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
            && name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'))
    });
    !value.is_empty()
        && value.trim() == value
        && !value.contains(['\r', '\n', '\0'])
        && !(value == "~" || value.starts_with("~/") || value.starts_with("~\\"))
        && !scheme
        && normalize_input(value, true, home) == value
}

/// `fileURLToPath` for the plain forms: `file:///path` and `file://localhost/path`, percent-decoded. Anything else is
/// left as spelled (TypeScript would throw).
fn file_url_path(url: &str) -> Option<String> {
    let rest = url.strip_prefix("file://")?;
    let path = rest
        .strip_prefix("localhost")
        .or(Some(rest))
        .filter(|path| path.starts_with('/'))?;
    let bytes = path.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'%'
            && let Some(code) = path
                .get(at + 1..at + 3)
                .and_then(|hex| u8::from_str_radix(hex, 16).ok())
        {
            out.push(code);
            at += 3;
        } else {
            out.push(bytes[at]);
            at += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// `normalizePath` (`packages/common/src/paths.ts`) with `~` expansion from `home`: unicode spaces become spaces and a
/// leading `@` goes only when `tool` is set (the file tools' spelling rules).
fn normalize_input(raw: &str, tool: bool, home: &Path) -> String {
    let mut text: String = if tool {
        raw.chars()
            .map(|c| if is_unicode_space(c) { ' ' } else { c })
            .collect()
    } else {
        raw.to_owned()
    };
    if tool && text.starts_with('@') {
        text.remove(0);
    }
    if text == "~" {
        return home.to_string_lossy().into_owned();
    }
    if let Some(rest) = text.strip_prefix("~/") {
        return home.join(rest).to_string_lossy().into_owned();
    }
    file_url_path(&text).unwrap_or(text)
}

/// The path a file tool names (`resolveToolPath` in `permission`'s `shared/home.ts`): `@` and unicode spaces
/// normalised, `~` expanded from `home`, relative paths joined to `cwd`, `..` collapsed lexically.
#[must_use]
pub fn resolve_tool_path(cwd: &str, raw: &str, home: &Path) -> PathBuf {
    let normalized = normalize_input(raw, true, home);
    let base = normalize_input(cwd, false, home);
    resolve(Path::new(&base), Path::new(&normalized))
}

/// The path a shell command's operand names (`shellPath`): a spelling with `..` stays unresolved so `canonical_path`
/// follows a symlink before the `..` that comes after it; every other spelling is a tool path.
#[must_use]
pub fn shell_path(cwd: &str, raw: &str, home: &Path) -> PathBuf {
    if !has_parent_segment(raw) || raw.starts_with('~') {
        return resolve_tool_path(cwd, raw, home);
    }
    if Path::new(raw).is_absolute() {
        return PathBuf::from(raw);
    }
    let base = resolve(Path::new(cwd), Path::new(""));
    PathBuf::from(format!("{}{MAIN_SEPARATOR}{raw}", base.display()))
}

/// The path a reservation check reads (`reservationPath`): the spelling the file tools normalise (`@` prefix, unicode
/// spaces, `~`), joined to `cwd` without collapsing its `..`, so `canonical_path` follows a symlink before the `..` after it.
#[must_use]
pub fn reservation_path(cwd: &str, raw: &str, home: &Path) -> PathBuf {
    let expanded = normalize_input(raw, true, home);
    if Path::new(&expanded).is_absolute() {
        PathBuf::from(expanded)
    } else {
        PathBuf::from(format!("{cwd}{MAIN_SEPARATOR}{expanded}"))
    }
}

/// Where a reservation is held (`team/store/workspace.ts`): the path as the lock names it, joined to the workspace
/// without collapsing, symlinks followed.
#[must_use]
pub fn held_path(workspace: &str, raw: &str) -> PathBuf {
    let joined = if Path::new(raw).is_absolute() {
        PathBuf::from(raw)
    } else {
        PathBuf::from(format!("{workspace}{MAIN_SEPARATOR}{raw}"))
    };
    canonical_path(&joined)
}

/// Where the symlink `path` points, as written in the link, or `None` when it is not a symlink.
fn link_target(path: &Path) -> Option<PathBuf> {
    let meta = look::symlink_metadata(path).ok()?;
    meta.file_type()
        .is_symlink()
        .then(|| fs::read_link(path).ok())
        .flatten()
}

/// `target` read from the link at `at`, joined with `rest`, as the string the walk continues with.
fn followed(target: &Path, base: &Path, rest: &[String]) -> String {
    let head = if target.is_absolute() {
        target.to_string_lossy().into_owned()
    } else {
        format!("{}{MAIN_SEPARATOR}{}", base.display(), target.display())
    };
    std::iter::once(head)
        .chain(rest.iter().cloned())
        .collect::<Vec<_>>()
        .join(std::path::MAIN_SEPARATOR_STR)
}

/// `file` made absolute and free of `.` and `..`, walking from the root so each `..` follows the symlinks before it.
fn with_parents(file: &str, hops: u32) -> PathBuf {
    let absolute = if Path::new(file).is_absolute() {
        PathBuf::from(file)
    } else {
        current_dir().join(file)
    };
    let root: PathBuf = absolute
        .components()
        .take_while(|c| matches!(c, Component::RootDir | Component::Prefix(_)))
        .map(Component::as_os_str)
        .collect();
    let text = absolute.to_string_lossy().into_owned();
    let tail = &text[root.to_string_lossy().len().min(text.len())..];
    let segments: Vec<String> = tail.split(MAIN_SEPARATOR).map(str::to_owned).collect();
    let mut current = root;
    for (index, segment) in segments.iter().enumerate() {
        if segment.is_empty() || segment == "." {
            continue;
        }
        if segment == ".." {
            current = dirname(&current);
            continue;
        }
        let next = current.join(segment);
        let target = if hops > 0 { link_target(&next) } else { None };
        let Some(target) = target else {
            current = next;
            continue;
        };
        return with_parents(
            &followed(&target, &current, &segments[index + 1..]),
            hops - 1,
        );
    }
    current
}

/// `file` with symlinks resolved, so one file reached through two paths has one name: the realpath of its deepest
/// existing ancestor joined with the rest (the file itself may not exist yet). `canonicalPath` in
/// `packages/common/src/canonical-path.ts`.
#[must_use]
pub fn canonical_path(file: &Path) -> PathBuf {
    canonical_hops(file, MAX_HOPS)
}

fn canonical_hops(file: &Path, hops: u32) -> PathBuf {
    let spelled = file.to_string_lossy();
    let absolute = if has_parent_segment(&spelled) {
        with_parents(&spelled, hops)
    } else {
        resolve(&current_dir(), file)
    };
    let mut rest: Vec<OsString> = Vec::new();
    let mut dir = absolute.clone();
    let mut skipped = false;
    loop {
        if let Ok(real) = look::canonicalize(&dir) {
            return rest.iter().rev().fold(real, |mut out, part| {
                out.push(part);
                out
            });
        }
        if hops > 0
            && let Some(target) = link_target(&dir)
        {
            let tail: Vec<String> = rest
                .iter()
                .rev()
                .map(|part| part.to_string_lossy().into_owned())
                .collect();
            let next = followed(&target, &dirname(&dir), &tail);
            return canonical_hops(Path::new(&next), hops - 1);
        }
        if !skipped {
            skipped = true;
            if let Some(present) = deepest_present_ancestor(&dir) {
                // Everything below the first missing component is missing too: one failed look-up, not one per level.
                while dir != present {
                    rest.push(dir.file_name().map(OsString::from).unwrap_or_default());
                    dir = dirname(&dir);
                }
                continue;
            }
        }
        let parent = dirname(&dir);
        if parent == dir {
            return absolute;
        }
        rest.push(dir.file_name().map(OsString::from).unwrap_or_default());
        dir = parent;
    }
}

/// `canonical_path` for many paths at once, while the disk does not change: each folder on the way is looked up once,
/// and nothing below a folder found missing is looked up at all. A path with `..`, or a relative one, goes through
/// `canonical_path` itself.
///
/// The answer is `canonical_path`'s: when `lstat` finds no `dir/name`, the canonical path of `dir/name` is the canonical
/// path of `dir` joined with `name` (the deepest existing ancestor is the same, or a link `dir` is followed the same
/// way), and everything below a missing folder is missing too.
#[derive(Default)]
pub struct CanonicalBatch {
    /// A folder or file as spelled: its canonical path, and whether `lstat` found nothing there.
    known: std::collections::HashMap<PathBuf, (PathBuf, bool)>,
}

impl CanonicalBatch {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// `canonical_path(file)`, reusing what this batch has already looked up.
    pub fn canonical(&mut self, file: &Path) -> PathBuf {
        if !file.is_absolute() || has_parent_segment(&file.to_string_lossy()) {
            return canonical_path(file);
        }
        self.entry(&resolve(Path::new(""), file)).0
    }

    /// The canonical path of `path` (absolute, free of `.` and `..`) and whether nothing is there.
    fn entry(&mut self, path: &Path) -> (PathBuf, bool) {
        if let Some(found) = self.known.get(path) {
            return found.clone();
        }
        let found = match (path.parent(), path.file_name()) {
            (Some(parent), Some(name)) => {
                let (real_parent, parent_missing) = self.entry(parent);
                if parent_missing {
                    (real_parent.join(name), true)
                } else {
                    Self::look_up(path, &real_parent.join(name))
                }
            }
            _ => (canonical_path(path), false),
        };
        self.known.insert(path.to_path_buf(), found.clone());
        found
    }

    /// One entry under a folder that exists (`joined`: its canonical path joined with the entry's name).
    fn look_up(path: &Path, joined: &Path) -> (PathBuf, bool) {
        match look::canonicalize(path) {
            Ok(real) => (real, false),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                match look::symlink_metadata(path) {
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                        (joined.to_path_buf(), true)
                    }
                    // A link that dangles, or a look-up that fails otherwise: the full walk decides.
                    _ => (canonical_path(path), false),
                }
            }
            Err(_) => (canonical_path(path), false),
        }
    }
}

/// The look-ups on the disk, counted in tests: each is a system call per path component, slow on an automounted volume.
mod look {
    use std::fs;
    use std::io;
    use std::path::{Path, PathBuf};

    #[cfg(test)]
    thread_local!(pub(super) static COUNT: std::cell::Cell<u32> = const { std::cell::Cell::new(0) });

    pub(super) fn canonicalize(path: &Path) -> io::Result<PathBuf> {
        #[cfg(test)]
        COUNT.with(|count| count.set(count.get() + 1));
        fs::canonicalize(path)
    }

    pub(super) fn symlink_metadata(path: &Path) -> io::Result<fs::Metadata> {
        #[cfg(test)]
        COUNT.with(|count| count.set(count.get() + 1));
        fs::symlink_metadata(path)
    }
}

/// The look-ups made on this thread since the last reset (`reset` true starts a new count).
#[cfg(test)]
pub(crate) fn look_count(reset: bool) -> u32 {
    look::COUNT.with(|count| {
        let seen = count.get();
        if reset {
            count.set(0);
        }
        seen
    })
}

/// The longest ancestor of `dir` (`dir` itself excluded) that a `lstat` finds, when `dir` is missing and the missing
/// part starts below it: a binary search, since once a prefix is missing every longer one is. A look-up that fails for
/// another reason than "not found" (a link loop, no permission) gives `None`, and the caller walks up level by level.
/// On a volume where a missing folder is slow to report (an automounted `/home`), this is one miss, not one per level.
fn deepest_present_ancestor(dir: &Path) -> Option<PathBuf> {
    let mut chain: Vec<&Path> = dir.ancestors().collect();
    chain.reverse();
    // chain[0] is the root (or a drive); chain[last] is `dir`, which the caller found missing.
    let (mut present, mut missing) = (0, chain.len() - 1);
    if missing <= 1 {
        return None;
    }
    // A link that dangles is found by `lstat` though it resolves to nothing: the level-by-level walk follows it.
    match look::symlink_metadata(dir) {
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        _ => return None,
    }
    while missing - present > 1 {
        let mid = present + (missing - present) / 2;
        match look::symlink_metadata(chain[mid]) {
            Ok(_) => present = mid,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => missing = mid,
            Err(_) => return None,
        }
    }
    Some(chain[present].to_path_buf())
}

/// Whether `file` is `dir` or under it, both resolved lexically (no symlink is followed here): `isWithin` in
/// `packages/common/src/paths.ts`.
#[must_use]
pub fn is_within(file: &Path, dir: &Path) -> bool {
    let base = current_dir();
    resolve(&base, file).starts_with(resolve(&base, dir))
}

#[cfg(test)]
#[cfg(unix)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;
    use tempfile::tempdir;

    fn real(dir: &tempfile::TempDir) -> PathBuf {
        fs::canonicalize(dir.path()).unwrap()
    }

    fn lookups(file: &Path) -> (PathBuf, u32) {
        look::COUNT.with(|count| count.set(0));
        let real = canonical_path(file);
        (real, look::COUNT.with(std::cell::Cell::get))
    }

    #[test]
    fn a_missing_tail_costs_a_few_look_ups_not_two_per_level() {
        let dir = tempdir().unwrap();
        let root = real(&dir);
        let deep = root.join("a/b/c/d/e/f/g/h/x.txt");
        let (resolved, count) = lookups(&deep);
        assert_eq!(resolved, deep);
        assert!(
            count <= 8,
            "{count} look-ups for a path 8 levels below a folder that exists"
        );
    }

    #[test]
    fn a_dangling_link_among_missing_levels_is_still_followed() {
        let dir = tempdir().unwrap();
        let root = real(&dir);
        fs::create_dir_all(root.join("out")).unwrap();
        symlink(root.join("out/new"), root.join("dangling")).unwrap();
        assert_eq!(canonical_path(&root.join("dangling")), root.join("out/new"));
        assert_eq!(
            canonical_path(&root.join("dangling/more/x")),
            root.join("out/new/more/x")
        );
        symlink(root.join("out/gone/deeper"), root.join("far")).unwrap();
        assert_eq!(
            canonical_path(&root.join("far/x")),
            root.join("out/gone/deeper/x")
        );
    }

    #[test]
    fn a_parent_segment_follows_the_link_before_it() {
        let dir = tempdir().unwrap();
        let root = real(&dir);
        fs::create_dir_all(root.join("main/sub")).unwrap();
        fs::create_dir_all(root.join("wt")).unwrap();
        symlink(root.join("main/sub"), root.join("wt/link")).unwrap();
        // `link/../x` is beside the link's target (`main`), not beside the link (`wt`), though `x` does not exist.
        let spelled = root.join("wt/link/../x");
        assert_eq!(canonical_path(&spelled), root.join("main/x"));
        assert_eq!(
            canonical_path(&root.join("wt/link/../../wt/y")),
            root.join("wt/y")
        );
    }

    #[test]
    fn a_dangling_symlink_is_followed_to_where_a_write_would_land() {
        let dir = tempdir().unwrap();
        let root = real(&dir);
        fs::create_dir_all(root.join("main")).unwrap();
        symlink(root.join("main/new.txt"), root.join("dangling")).unwrap();
        assert_eq!(
            canonical_path(&root.join("dangling")),
            root.join("main/new.txt")
        );
        symlink("main/later", root.join("relative")).unwrap();
        assert_eq!(
            canonical_path(&root.join("relative/deep/x")),
            root.join("main/later/deep/x")
        );
    }

    #[test]
    fn a_missing_tail_under_a_symlinked_parent_lands_in_the_target() {
        let dir = tempdir().unwrap();
        let root = real(&dir);
        fs::create_dir_all(root.join("main")).unwrap();
        symlink(root.join("main"), root.join("link")).unwrap();
        assert_eq!(
            canonical_path(&root.join("link/not/yet/x.txt")),
            root.join("main/not/yet/x.txt")
        );
    }

    #[test]
    fn a_link_loop_stops() {
        let dir = tempdir().unwrap();
        let root = real(&dir);
        symlink(root.join("b"), root.join("a")).unwrap();
        symlink(root.join("a"), root.join("b")).unwrap();
        let _ = canonical_path(&root.join("a/x"));
        let _ = canonical_path(&root.join("a/../x"));
    }

    #[test]
    fn the_file_tools_spell_paths_by_their_own_rules() {
        let home = Path::new("/home/me");
        assert_eq!(
            resolve_tool_path("/work/wt", "@src/a.ts", home),
            Path::new("/work/wt/src/a.ts")
        );
        assert_eq!(
            resolve_tool_path("/work/wt", "src\u{00A0}x/a.ts", home),
            Path::new("/work/wt/src x/a.ts")
        );
        assert_eq!(
            resolve_tool_path("/work/wt", "~/x/../y", home),
            Path::new("/home/me/y")
        );
        assert_eq!(
            resolve_tool_path("/work/wt", "~", home),
            Path::new("/home/me")
        );
        // `~user` is not expanded: it is a name under the working directory.
        assert_eq!(
            resolve_tool_path("/work/wt", "~user/x", home),
            Path::new("/work/wt/~user/x")
        );
        assert_eq!(
            resolve_tool_path("/work/wt", "../main/x/", home),
            Path::new("/work/main/x")
        );
        assert_eq!(
            resolve_tool_path("/work/wt", "file:///a/b%20c", home),
            Path::new("/a/b c")
        );
    }

    #[test]
    fn a_shell_word_with_a_parent_segment_stays_unresolved() {
        let home = Path::new("/home/me");
        assert_eq!(
            shell_path("/work/wt", "link/../x", home),
            Path::new("/work/wt/link/../x")
        );
        assert_eq!(
            shell_path("/work/wt", "/a/../b", home),
            Path::new("/a/../b")
        );
        // A `~` word, and a word whose `..` hides behind the `@`, take the tool's lexical road.
        assert_eq!(
            shell_path("/work/wt", "~/a/../b", home),
            Path::new("/home/me/b")
        );
        assert_eq!(shell_path("/work/wt", "@../b", home), Path::new("/work/b"));
    }

    #[test]
    fn containment_is_lexical() {
        assert!(is_within(Path::new("/a/b"), Path::new("/a")));
        assert!(is_within(Path::new("/a"), Path::new("/a")));
        assert!(is_within(Path::new("/a/b/../c"), Path::new("/a")));
        assert!(!is_within(Path::new("/ab"), Path::new("/a")));
        assert!(!is_within(Path::new("/a/../b"), Path::new("/a")));
        assert!(is_within(Path::new("/anything"), Path::new("/")));
    }

    /// One batch answers every path as `canonical_path` does: folders that exist, a symlinked store folder, a dangling
    /// link, a link to a file, missing chains under each, and paths the batch hands to `canonical_path` itself.
    #[test]
    fn a_batch_gives_the_canonical_path_of_each_path() {
        let dir = tempdir().unwrap();
        let root = real(&dir);
        fs::create_dir_all(root.join("home/.config")).unwrap();
        fs::create_dir_all(root.join("elsewhere/agent")).unwrap();
        fs::write(root.join("elsewhere/agent/auth.json"), "{}").unwrap();
        fs::write(root.join("home/.netrc-real"), "").unwrap();
        symlink(root.join("elsewhere"), root.join("home/.octocode")).unwrap();
        symlink(root.join("gone/store"), root.join("home/.pi")).unwrap();
        symlink(root.join("home/.netrc-real"), root.join("home/.netrc")).unwrap();
        fs::write(root.join("home/plain"), "").unwrap();
        let paths = [
            "home",
            "home/.octocode",
            "home/.octocode/agent/auth.json",
            "home/.octocode/agent/mcp-auth.json",
            "home/.octocode/missing/deeper/auth.json",
            "home/.pi",
            "home/.pi/agent",
            "home/.pi/agent/auth.json",
            "home/.netrc",
            "home/.config/gh/hosts.yml",
            "home/.aws/credentials",
            "home/plain/below",
            "home/./.config//gh",
            "home/.octocode/../plain",
            "no-home/.claude/.credentials.json",
            "no-home/.claude",
        ];
        let mut batch = CanonicalBatch::new();
        for each in paths {
            let file = PathBuf::from(format!("{}/{each}", root.display()));
            assert_eq!(batch.canonical(&file), canonical_path(&file), "{each}");
        }
        assert_eq!(
            batch.canonical(Path::new("relative/x")),
            canonical_path(Path::new("relative/x"))
        );
    }
}
