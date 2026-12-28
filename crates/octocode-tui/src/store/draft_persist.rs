//! Crash-proof TUI editor draft autosave.
//!
//! Persists unsent non-empty editor drafts atomically (write temp + rename, mode 0600 on unix)
//! per workspace directory under `~/.octocode/temp/drafts/<fnv1a64-of-cwd>.json` (or
//! `$OCTOCODE_HOME/temp/drafts/<fnv1a64-of-cwd>.json` when `OCTOCODE_HOME` is set), so user
//! worktrees are never polluted. Only wired into real interactive sessions in `app/run.rs`.

use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write as _};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

const DRAFT_VERSION: u32 = 1;
/// Hard ceiling on persisted draft size (512 KiB).
const MAX_DRAFT_BYTES: usize = 512 * 1024;
/// Expire stale unsent drafts older than 24 hours so ancient text never hijacks a fresh session.
const MAX_DRAFT_AGE_MS: u64 = 24 * 60 * 60 * 1000;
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
        return clear_draft(path);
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
    if record.updated_at_ms > 0 {
        let now_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| u64::try_from(d.as_millis()).unwrap_or(0))
            .unwrap_or(0);
        if now_ms > record.updated_at_ms && now_ms - record.updated_at_ms > MAX_DRAFT_AGE_MS {
            let _ = clear_draft(path);
            return None;
        }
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

/// How long an exit waits for the disk before it gives up on the last draft.
const SETTLE_LIMIT: Duration = Duration::from_secs(2);

/// What the writer thread does with the draft file; each one is the whole intended state, so only the newest matters.
#[derive(Debug, PartialEq, Eq)]
enum Op {
    Save(String),
    Clear,
}

enum Job {
    Op(Op),
    /// Answers once every operation sent before it has been applied (or replaced by a newer one).
    Barrier(Sender<()>),
}

/// The thread that owns the draft file's writes: one queue in send order, so a save can never land after a later clear,
/// and a burst of operations writes only the newest. The UI thread only sends.
#[derive(Debug)]
struct Writer {
    jobs: Option<Sender<Job>>,
    thread: Option<JoinHandle<()>>,
    /// The last write failed: the next flush writes the same text again.
    failed: Arc<AtomicBool>,
    /// Tests hold this to keep the writer from reaching the disk, to see what the caller does meanwhile.
    #[cfg(test)]
    gate: Arc<std::sync::Mutex<()>>,
}

impl Writer {
    fn spawn(path: PathBuf, cwd: String) -> Self {
        let (jobs, queue) = mpsc::channel();
        let failed = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&failed);
        #[cfg(test)]
        let gate = Arc::new(std::sync::Mutex::new(()));
        #[cfg(test)]
        let held_by = Arc::clone(&gate);
        let thread = std::thread::Builder::new()
            .name("octocode-draft-writer".into())
            .spawn(move || {
                run_writer(
                    &queue,
                    &path,
                    &cwd,
                    &flag,
                    #[cfg(test)]
                    &held_by,
                );
            })
            .ok();
        Self {
            jobs: thread.is_some().then_some(jobs),
            thread,
            failed,
            #[cfg(test)]
            gate,
        }
    }

    /// Sends `op`; with no writer thread it is written here, so a draft is never dropped silently.
    fn send(&self, op: Op, path: &Path, cwd: &str) {
        let unsent = match &self.jobs {
            Some(jobs) => match jobs.send(Job::Op(op)) {
                Ok(()) => return,
                Err(mpsc::SendError(Job::Op(op))) => op,
                Err(mpsc::SendError(Job::Barrier(_))) => return,
            },
            None => op,
        };
        self.failed
            .store(apply(&unsent, path, cwd).is_err(), Ordering::Relaxed);
    }

    /// Waits until everything sent so far is on disk, for at most `SETTLE_LIMIT`.
    fn settle(&self) {
        let Some(jobs) = &self.jobs else {
            return;
        };
        let (done, wait) = mpsc::channel();
        if jobs.send(Job::Barrier(done)).is_ok() {
            let _ = wait.recv_timeout(SETTLE_LIMIT);
        }
    }
}

impl Drop for Writer {
    /// Ends the thread with the app: it applies what is queued, then stops.
    fn drop(&mut self) {
        self.jobs = None;
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn apply(op: &Op, path: &Path, cwd: &str) -> std::io::Result<()> {
    match op {
        Op::Save(text) => save_draft(path, cwd, text),
        Op::Clear => clear_draft(path),
    }
}

/// The writer's loop: waits for a job, takes everything already queued behind it, applies only the newest operation, then
/// answers the barriers it took. Ends when the sender is dropped and the queue is empty.
fn run_writer(
    queue: &Receiver<Job>,
    path: &Path,
    cwd: &str,
    failed: &AtomicBool,
    #[cfg(test)] gate: &std::sync::Mutex<()>,
) {
    while let Ok(first) = queue.recv() {
        let mut newest = None;
        let mut barriers = Vec::new();
        let mut take = |job: Job| match job {
            Job::Op(op) => newest = Some(op),
            Job::Barrier(done) => barriers.push(done),
        };
        take(first);
        while let Ok(next) = queue.try_recv() {
            take(next);
        }
        #[cfg(test)]
        let _open = gate.lock();
        if let Some(op) = newest {
            failed.store(apply(&op, path, cwd).is_err(), Ordering::Relaxed);
        }
        for done in barriers {
            let _ = done.send(());
        }
    }
}

/// Debounced autosave controller owned by the interactive `app/run.rs` loop. Writes happen on a thread of their own
/// (`Writer`); only `flush_now` (exit) waits for the disk.
#[derive(Debug)]
pub struct DraftAutosaver {
    path: PathBuf,
    cwd: String,
    last_rev: u64,
    last_saved_text: String,
    pending_since: Option<Instant>,
    debounce: Duration,
    writer: Writer,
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
            writer: Writer::spawn(path.clone(), cwd.clone()),
            path,
            cwd,
            last_rev: initial_rev,
            last_saved_text: initial_text,
            pending_since: None,
            debounce,
        }
    }

    /// A failed write is forgotten as saved, so the same text is written again at the next flush.
    fn forget_failed_save(&mut self) {
        if self.writer.failed.swap(false, Ordering::Relaxed) {
            self.last_saved_text.clear();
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
            // A save still queued is replaced by this clear: a submitted draft never comes back.
            if !self.last_saved_text.is_empty() {
                self.writer.send(Op::Clear, &self.path, &self.cwd);
                self.last_saved_text.clear();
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

    /// Hands the pending draft to the writer if its debounce window has elapsed.
    pub fn flush_if_due_with(&mut self, text_fn: impl FnOnce() -> String, now: Instant) -> bool {
        if self.next_deadline().is_some_and(|due| due <= now) {
            let text = text_fn();
            self.pending_since = None;
            self.queue(&text);
            true
        } else {
            false
        }
    }

    /// Persists or clears the current draft and waits for the disk (used on exit/signal).
    pub fn flush_now(&mut self, text: &str) {
        self.pending_since = None;
        self.queue(text);
        self.writer.settle();
        self.forget_failed_save();
    }

    /// Queues the save of `text`, or the clear of a blank one, unless the file already holds it.
    fn queue(&mut self, text: &str) {
        self.forget_failed_save();
        if text.trim().is_empty() {
            if !self.last_saved_text.is_empty() {
                self.writer.send(Op::Clear, &self.path, &self.cwd);
                self.last_saved_text.clear();
            }
        } else if text != self.last_saved_text {
            self.writer
                .send(Op::Save(text.to_string()), &self.path, &self.cwd);
            self.last_saved_text = text.to_string();
        }
    }

    /// Waits until every write queued so far is on disk.
    #[cfg(test)]
    fn settle(&self) {
        self.writer.settle();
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
        saver.settle();
        assert_eq!(load_draft(&path, cwd).as_deref(), Some("hello world"));
        assert_eq!(saver.next_deadline(), None);

        // Submitting/clearing empties the editor and deletes the draft immediately.
        saver.note_editor_with(2, String::new, t0 + Duration::from_millis(250));
        saver.settle();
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

    fn saver_at(path: &Path) -> DraftAutosaver {
        DraftAutosaver::with_debounce(
            path.to_path_buf(),
            "/work/app".into(),
            0,
            String::new(),
            Duration::ZERO,
        )
    }

    #[test]
    fn a_save_never_lands_after_a_later_clear() {
        let dir = temp_dir("order");
        let path = dir.join("draft.json");
        let mut saver = saver_at(&path);
        let t0 = Instant::now();
        for round in 0..200u64 {
            // Type, let the debounce hand the draft over, then submit at once.
            saver.note_editor_with(round * 2 + 1, || format!("draft {round}"), t0);
            assert!(saver.flush_if_due_with(|| format!("draft {round}"), t0));
            saver.note_editor_with(round * 2 + 2, String::new, t0);
            saver.settle();
            assert!(!path.exists(), "round {round}: a submitted draft came back");
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn saving_does_not_wait_for_the_disk_and_a_clear_overtakes_a_queued_save() {
        let dir = temp_dir("async");
        let path = dir.join("draft.json");
        let mut saver = saver_at(&path);
        let t0 = Instant::now();
        let closed = Arc::clone(&saver.writer.gate);
        let hold = closed.lock().unwrap();
        // The disk is held up: the caller still returns, and nothing is written yet.
        saver.note_editor_with(1, || "typed".into(), t0);
        assert!(saver.flush_if_due_with(|| "typed".into(), t0));
        assert!(
            !path.exists(),
            "the save is not on disk while the writer waits"
        );
        // Submit while that save is queued: when the disk answers, the draft must not come back.
        saver.note_editor_with(2, String::new, t0);
        drop(hold);
        saver.settle();
        assert!(!path.exists(), "a submitted draft came back");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_burst_of_saves_writes_the_newest_draft() {
        let dir = temp_dir("newest");
        let path = dir.join("draft.json");
        let mut saver = saver_at(&path);
        let t0 = Instant::now();
        for round in 0..50u64 {
            saver.note_editor_with(round + 1, || format!("draft {round}"), t0);
            saver.flush_if_due_with(|| format!("draft {round}"), t0);
        }
        saver.settle();
        assert_eq!(load_draft(&path, "/work/app").as_deref(), Some("draft 49"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn flush_now_has_written_when_it_returns_and_dropping_ends_the_writer() {
        let dir = temp_dir("exit");
        let path = dir.join("draft.json");
        let mut saver = saver_at(&path);
        saver.flush_now("kept at exit");
        assert_eq!(
            load_draft(&path, "/work/app").as_deref(),
            Some("kept at exit")
        );
        // A save handed over but not awaited still lands when the saver is dropped.
        let t0 = Instant::now();
        saver.note_editor_with(1, || "queued last".into(), t0);
        assert!(saver.flush_if_due_with(|| "queued last".into(), t0));
        drop(saver);
        assert_eq!(
            load_draft(&path, "/work/app").as_deref(),
            Some("queued last")
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_failed_write_is_tried_again_at_the_next_flush() {
        let dir = temp_dir("retry");
        // The draft's folder is a file: the first write cannot succeed.
        let blocker = dir.join("drafts");
        fs::write(&blocker, "not a folder").unwrap();
        let path = blocker.join("draft.json");
        let mut saver = saver_at(&path);
        saver.flush_now("keep me");
        assert!(!path.exists());
        fs::remove_file(&blocker).unwrap();
        saver.flush_now("keep me");
        assert_eq!(load_draft(&path, "/work/app").as_deref(), Some("keep me"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_oversized_draft_clears_the_file_and_a_stale_one_is_not_restored() {
        let dir = temp_dir("limits");
        let path = dir.join("draft.json");
        let mut saver = saver_at(&path);
        saver.flush_now("small");
        assert!(path.exists());
        saver.flush_now(&"x".repeat(MAX_DRAFT_BYTES + 1));
        assert!(!path.exists(), "over 512 KiB clears the saved draft");
        let stale = DraftRecord {
            version: DRAFT_VERSION,
            cwd: "/work/app".into(),
            text: "old".into(),
            updated_at_ms: 1,
        };
        fs::write(&path, serde_json::to_vec(&stale).unwrap()).unwrap();
        assert_eq!(load_draft(&path, "/work/app"), None);
        let _ = fs::remove_dir_all(&dir);
    }
}
