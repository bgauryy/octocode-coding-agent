//! The change-notice watch filter: which raw directory events reach Node, and when.
//!
//! The watcher feeds every event to `WatchFilter::push`. Tooling folders, git-ignored paths and temp files are dropped
//! at once. A dot-prefixed name that appears and goes within the settle window (an editor's `.!123!file`, a lock's
//! `.owner.pending-…`) is churn and dropped too. What remains is held back until its path is quiet for the settle
//! window, then comes out of `drain` once per path with its final existence.

use ignore::gitignore::Gitignore;
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

/// A raw event: the absolute path that may have changed, whether it exists now, and when.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawEvent {
    pub path: PathBuf,
    pub exists: bool,
    pub at_ms: u64,
}

/// An event that passed the filter.
pub type Passed = RawEvent;

/// Folders no session holds work in: their churn is tooling, not someone's edit.
const TOOLING: [&str; 4] = [".git", "node_modules", "target", ".octocode"];
/// Most `.gitignore` files remembered; past it the cache starts over.
const MAX_RULE_FILES: usize = 256;

struct Rules {
    stamp: Option<SystemTime>,
    matcher: Option<Gitignore>,
}

struct Pending {
    last: RawEvent,
    saw_present: bool,
    saw_absent: bool,
}

pub struct WatchFilter {
    root: PathBuf,
    settle_ms: u64,
    held: BTreeSet<PathBuf>,
    rules: BTreeMap<PathBuf, Rules>,
    pending: BTreeMap<PathBuf, Pending>,
}

/// A name that editors and atomic writers leave behind: a trailing `~`, a temp or swap extension, an Emacs lock, Vim's probe.
fn is_temp_name(name: &str) -> bool {
    const SUFFIXES: [&str; 8] = [
        ".tmp", ".temp", ".swp", ".swx", ".swo", ".part", ".crswap", "~",
    ];
    // A hidden lock file or its pending owner is a tool's bookkeeping, whether or not it lingers; a visible `Cargo.lock` is not.
    (is_hidden(name) && (name.contains(".lock") || name.contains(".pending-")))
        || name == "4913"
        || name.starts_with(".#")
        || (name.starts_with('#') && name.ends_with('#'))
        || SUFFIXES.iter().any(|suffix| name.ends_with(suffix))
}

fn is_hidden(name: &str) -> bool {
    name.starts_with('.') && name != "." && name != ".."
}

impl WatchFilter {
    #[must_use]
    pub fn new(root: &Path, settle_ms: u64) -> Self {
        Self {
            root: root.to_owned(),
            settle_ms,
            held: BTreeSet::new(),
            rules: BTreeMap::new(),
            pending: BTreeMap::new(),
        }
    }

    /// Files a session holds: never filtered as noise.
    pub fn set_held(&mut self, held: Vec<PathBuf>) {
        self.held = held.into_iter().collect();
    }

    fn rules_of(&mut self, dir: &Path) -> Option<&Gitignore> {
        let file = dir.join(".gitignore");
        let stamp = std::fs::metadata(&file)
            .and_then(|meta| meta.modified())
            .ok();
        if self.rules.get(dir).is_none_or(|known| known.stamp != stamp) {
            if self.rules.len() >= MAX_RULE_FILES {
                self.rules.clear();
            }
            let matcher = stamp.map(|_| Gitignore::new(&file).0);
            self.rules.insert(dir.to_owned(), Rules { stamp, matcher });
        }
        self.rules.get(dir).and_then(|known| known.matcher.as_ref())
    }

    /// Whether the `.gitignore` of the root or of any folder down to the path ignores it (as a folder too: it may be gone).
    fn gitignored(&mut self, relative: &Path) -> bool {
        let absolute = self.root.join(relative);
        let mut dir = self.root.clone();
        let mut parts: Vec<_> = relative.components().collect();
        parts.pop();
        let mut folders = vec![dir.clone()];
        for part in parts {
            dir.push(part);
            folders.push(dir.clone());
        }
        folders.into_iter().any(|folder| {
            let Ok(inside) = absolute.strip_prefix(&folder) else {
                return false;
            };
            self.rules_of(&folder).is_some_and(|rules| {
                rules.matched_path_or_any_parents(inside, false).is_ignore()
                    || rules.matched_path_or_any_parents(inside, true).is_ignore()
            })
        })
    }

    /// Whether the path is noise by its place or name alone (held paths never are).
    fn is_noise(&mut self, path: &Path) -> bool {
        if self.held.contains(path) {
            return false;
        }
        let Ok(relative) = path.strip_prefix(&self.root) else {
            return true;
        };
        let names: Vec<String> = relative
            .components()
            .map(|part| part.as_os_str().to_string_lossy().into_owned())
            .collect();
        if names.is_empty()
            || names
                .iter()
                .any(|name| TOOLING.contains(&name.as_str()) || is_temp_name(name))
        {
            return true;
        }
        let relative = relative.to_owned();
        self.gitignored(&relative)
    }

    pub fn push(&mut self, event: RawEvent) {
        if self.is_noise(&event.path) {
            return;
        }
        let entry = self
            .pending
            .entry(event.path.clone())
            .or_insert_with(|| Pending {
                last: event.clone(),
                saw_present: false,
                saw_absent: false,
            });
        entry.saw_present |= event.exists;
        entry.saw_absent |= !event.exists;
        if event.at_ms >= entry.last.at_ms {
            entry.last = event;
        }
    }

    /// Events whose path has been quiet for the settle window at `now_ms`; one per path, with its final existence. A
    /// hidden name seen both present and absent in its window is churn and is dropped.
    pub fn drain(&mut self, now_ms: u64) -> Vec<Passed> {
        let settle = self.settle_ms;
        let ready: Vec<PathBuf> = self
            .pending
            .iter()
            .filter(|(_, p)| now_ms >= p.last.at_ms.saturating_add(settle))
            .map(|(path, _)| path.clone())
            .collect();
        let mut out = Vec::new();
        for path in ready {
            let Some(p) = self.pending.remove(&path) else {
                continue;
            };
            let hidden = path
                .file_name()
                .is_some_and(|name| is_hidden(&name.to_string_lossy()));
            if hidden && p.saw_present && p.saw_absent && !self.held.contains(&path) {
                continue;
            }
            out.push(p.last);
        }
        out
    }

    /// When the next pending path settles.
    #[must_use]
    pub fn next_due(&self) -> Option<u64> {
        self.pending
            .values()
            .map(|p| p.last.at_ms.saturating_add(self.settle_ms))
            .min()
    }
}

#[cfg(test)]
#[path = "watch_filter_tests.rs"]
mod tests;
