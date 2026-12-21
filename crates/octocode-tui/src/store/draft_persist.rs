//! Crash-proof TUI editor draft autosave.
//!
//! Persists unsent non-empty editor drafts atomically (write temp + rename, mode 0600 on unix)
//! per workspace directory under `~/.octocode/temp/drafts/<fnv1a64-of-cwd>.json` (or
//! `$OCTOCODE_HOME/temp/drafts/<fnv1a64-of-cwd>.json` when `OCTOCODE_HOME` is set), so user
//! worktrees are never polluted. Only wired into real interactive sessions in `app/run.rs`.

use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write as _};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

const DRAFT_VERSION: u32 = 1;
/// Hard ceiling on persisted draft size (512 KiB).
const MAX_DRAFT_BYTES: usize = 512 * 1024;
/// Default key-pause debounce before writing to disk.
pub const DEFAULT_DEBOUNCE: Duration = Duration::from_millis(400);

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct DraftRecord {
    version: u32,
    cwd: String,
    text: String,
    updated_at_ms: u64,
}

/// Deterministic 64-bit FNV-1a hash of `cwd`, formatted as 16 lowercase hex digits.
pub fn cwd_hash(cwd: &str) -> String {
    const OFFSET_BASIS: u64 = 0xcbf2_9ce4_8422_2325;
    const PRIME: u64 = 0x0100_0000_01b3;
    let mut hash = OFFSET_BASIS;
    for byte in cwd.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(PRIME);
    }
    format!("{hash:016x}")
}

/// Resolves the draft file path for `cwd` using the process environment.
pub fn default_draft_path(cwd: &str) -> Option<PathBuf> {
    draft_path_from_env(cwd, |name| std::env::var(name).ok())
}

/// Resolves the draft file path for `cwd` from an explicit environment lookup (for tests).
pub fn draft_path_from_env(cwd: &str, env: impl Fn(&str) -> Option<String>) -> Option<PathBuf> {
    let cwd = cwd.trim();
    if cwd.is_empty() {
        return None;
    }
    let home = env("HOME")
        .or_else(|| env("USERPROFILE"))
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from);
    let base = env("OCTOCODE_HOME")
        .filter(|value| !value.trim().is_empty())
        .map(|value| {
            let trimmed = value.trim();
            match (trimmed, &home) {
                ("~", Some(home)) => home.clone(),
                (val, Some(home)) if val.starts_with("~/") => home.join(&val[2..]),
                _ => PathBuf::from(trimmed),
            }
        })
        .or_else(|| home.map(|home| home.join(".octocode")))?;
    Some(
        base.join("temp")
            .join("drafts")
            .join(format!("{}.json", cwd_hash(cwd))),
    )
}

/// Atomically writes `text` for `cwd` to `path` (mode 0600 on unix), or clears `path` if `text` is blank.
pub fn save_draft(path: &Path, cwd: &str, text: &str) -> std::io::Result<()> {
    if text.trim().is_empty() {
        return clear_draft(path);
    }
    if text.len() > MAX_DRAFT_BYTES {
        return Ok(());
    }
    let Some(parent) = path.parent() else {
        return Ok(());
    };
    ensure_private_dir(parent)?;

    let updated_at_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
        .unwrap_or(0);
    let record = DraftRecord {
        version: DRAFT_VERSION,
        cwd: cwd.to_string(),
        text: text.to_string(),
        updated_at_ms,
    };
    let payload = serde_json::to_vec(&record)
        .map_err(|err| std::io::Error::new(ErrorKind::InvalidData, err))?;

    let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let file_name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("draft");
    let tmp_path = parent.join(format!(".{file_name}.tmp.{}.{seq}", std::process::id()));

    let write_result = (|| -> std::io::Result<()> {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            opts.mode(0o600);
        }
        let mut file = opts.open(&tmp_path)?;
        file.write_all(&payload)?;
        file.flush()?;
        file.sync_data()?;
        drop(file);
        fs::rename(&tmp_path, path)?;
        Ok(())
    })();

    if write_result.is_err() {
        let _ = fs::remove_file(&tmp_path);
    }
    write_result
}

/// Removes the persisted draft file if it exists.
pub fn clear_draft(path: &Path) -> std::io::Result<()> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(()),
        Err(err) => Err(err),
    }
}

/// Loads a saved non-empty draft for `expected_cwd`, returning `None` on missing, corrupt, or mismatched files.
pub fn load_draft(path: &Path, expected_cwd: &str) -> Option<String> {
    let meta = fs::metadata(path).ok()?;
    if !meta.is_file() || meta.len() > (MAX_DRAFT_BYTES as u64) * 2 {
        return None;
    }
    let raw = fs::read_to_string(path).ok()?;
    let record: DraftRecord = serde_json::from_str(&raw).ok()?;
    if record.version != DRAFT_VERSION || record.cwd != expected_cwd {
        return None;
    }
    if record.text.trim().is_empty() {
        return None;
    }
    Some(record.text)
}

fn ensure_private_dir(dir: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let _ = fs::set_permissions(dir, fs::Permissions::from_mode(0o700));
    }
    Ok(())
}

/// Debounced autosave controller owned by the interactive `app/run.rs` loop.
#[derive(Debug)]
pub struct DraftAutosaver {
    path: PathBuf,
    cwd: String,
    last_rev: u64,
    last_saved_text: String,
    pending_since: Option<Instant>,
    debounce: Duration,
}

impl DraftAutosaver {
    pub fn new(path: PathBuf, cwd: String, initial_rev: u64, initial_text: String) -> Self {
        Self::with_debounce(path, cwd, initial_rev, initial_text, DEFAULT_DEBOUNCE)
    }

    pub fn with_debounce(
        path: PathBuf,
        cwd: String,
        initial_rev: u64,
        initial_text: String,
        debounce: Duration,
    ) -> Self {
        Self {
            path,
            cwd,
            last_rev: initial_rev,
            last_saved_text: initial_text,
            pending_since: None,
            debounce,
        }
    }

    /// Observes the editor revision; clears immediately when emptied/submitted, or arms the debounce timer.
    pub fn note_editor_with(&mut self, rev: u64, text_fn: impl FnOnce() -> String, now: Instant) {
        if rev == self.last_rev {
            return;
        }
        self.last_rev = rev;
        let text = text_fn();
        if text.trim().is_empty() {
            self.pending_since = None;
            if !self.last_saved_text.is_empty() {
                let _ = clear_draft(&self.path);
                self.last_saved_text.clear();
            } else {
                let _ = clear_draft(&self.path);
            }
        } else if text != self.last_saved_text {
            self.pending_since = Some(now);
        } else {
            self.pending_since = None;
        }
    }

    /// Next wake deadline for a pending debounced save.
    pub fn next_deadline(&self) -> Option<Instant> {
        self.pending_since.map(|since| since + self.debounce)
    }

    /// Writes the pending draft if its debounce window has elapsed.
    pub fn flush_if_due_with(&mut self, text_fn: impl FnOnce() -> String, now: Instant) -> bool {
        if self.next_deadline().is_some_and(|due| due <= now) {
            let text = text_fn();
            self.flush_now(&text);
            true
        } else {
            false
        }
    }

    /// Immediately persists or clears the current draft (used on exit/signal).
    pub fn flush_now(&mut self, text: &str) {
        self.pending_since = None;
        if text.trim().is_empty() {
            if !self.last_saved_text.is_empty() {
                let _ = clear_draft(&self.path);
                self.last_saved_text.clear();
            }
            return;
        }
        if text != self.last_saved_text && save_draft(&self.path, &self.cwd, text).is_ok() {
            self.last_saved_text = text.to_string();
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]

    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "octocode-draft-persist-test-{label}-{}-{seq}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn cwd_hash_is_deterministic_and_distinct() {
        let a = cwd_hash("/Users/dev/project-a");
        let b = cwd_hash("/Users/dev/project-b");
        assert_eq!(a.len(), 16);
        assert_eq!(a, cwd_hash("/Users/dev/project-a"));
        assert_ne!(a, b);
    }

    #[test]
    fn draft_path_uses_octocode_home_or_home_dot_octocode() {
        let with_home = draft_path_from_env("/work/repo", |k| match k {
            "HOME" => Some("/Users/alice".into()),
            _ => None,
        })
        .unwrap();
        assert_eq!(
            with_home,
            PathBuf::from(format!(
                "/Users/alice/.octocode/temp/drafts/{}.json",
                cwd_hash("/work/repo")
            ))
        );

        let with_override = draft_path_from_env("/work/repo", |k| match k {
            "HOME" => Some("/Users/alice".into()),
            "OCTOCODE_HOME" => Some("/tmp/custom-home".into()),
            _ => None,
        })
        .unwrap();
        assert_eq!(
            with_override,
            PathBuf::from(format!(
                "/tmp/custom-home/temp/drafts/{}.json",
                cwd_hash("/work/repo")
            ))
        );

        assert!(draft_path_from_env("   ", |_| Some("/Users/alice".into())).is_none());
    }

    #[test]
    fn save_load_and_clear_roundtrip_with_private_permissions() {
        let dir = temp_dir("roundtrip");
        let path = dir.join("drafts").join("workspace.json");
        let cwd = "/Users/alice/repo";
        let draft = "line one\nline two with unicode 🚀";

        save_draft(&path, cwd, draft).unwrap();
        assert_eq!(load_draft(&path, cwd).as_deref(), Some(draft));
        // Mismatched cwd must not restore another workspace's draft.
        assert_eq!(load_draft(&path, "/Users/alice/other"), None);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        // Saving whitespace clears the file.
        save_draft(&path, cwd, "   \n  ").unwrap();
        assert!(!path.exists());
        assert_eq!(load_draft(&path, cwd), None);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn load_draft_ignores_corrupt_json() {
        let dir = temp_dir("corrupt");
        let path = dir.join("broken.json");
        fs::write(&path, "{not valid json").unwrap();
        assert_eq!(load_draft(&path, "/work"), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn autosaver_debounces_writes_and_clears_immediately_on_empty() {
        let dir = temp_dir("autosaver");
        let path = dir.join("draft.json");
        let cwd = "/work/app";
        let t0 = Instant::now();
        let debounce = Duration::from_millis(200);
        let mut saver =
            DraftAutosaver::with_debounce(path.clone(), cwd.into(), 0, String::new(), debounce);

        // User types a draft: armed, not written yet.
        saver.note_editor_with(1, || "hello world".into(), t0);
        assert_eq!(saver.next_deadline(), Some(t0 + debounce));
        assert!(!saver.flush_if_due_with(|| "hello world".into(), t0 + Duration::from_millis(100)));
        assert!(!path.exists());

        // After debounce elapses, draft is persisted.
        assert!(saver.flush_if_due_with(|| "hello world".into(), t0 + debounce));
        assert_eq!(load_draft(&path, cwd).as_deref(), Some("hello world"));
        assert_eq!(saver.next_deadline(), None);

        // Submitting/clearing empties the editor and deletes the draft immediately.
        saver.note_editor_with(2, String::new, t0 + Duration::from_millis(250));
        assert!(!path.exists());
        assert_eq!(saver.next_deadline(), None);

        // Unflushed typing is persisted by flush_now (e.g. on exit/signal).
        saver.note_editor_with(
            3,
            || "unsent before crash".into(),
            t0 + Duration::from_millis(300),
        );
        assert!(!path.exists());
        saver.flush_now("unsent before crash");
        assert_eq!(
            load_draft(&path, cwd).as_deref(),
            Some("unsent before crash")
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
