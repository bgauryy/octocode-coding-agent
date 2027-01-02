//! Appending to a session file: the write itself, the sync to the drive off the calling thread, and telling what a
//! failed append left at the end of the file.
//!
//! An append ends in no `fsync`: on some systems that call waits seconds for the drive. The record is in the operating
//! system's cache at once, so a crash of this process loses nothing and another process reads it immediately. The sync
//! waits for the file to go quiet: it runs `SYNC_IDLE` after the last append, and at most `SYNC_MAX_DELAY` after the
//! first unsynced one, so a burst of appends costs one `fsync`. A process that exits syncs what is still unsynced
//! (`sync_pending`). A sync that fails marks the file; the next append to it flushes synchronously, so the same error
//! surfaces through that append's own failure path, and a flush that succeeds clears the mark.

use std::collections::{HashMap, HashSet};
use std::fs::{File, OpenOptions};
use std::io::{self, ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Condvar, LazyLock, Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

/// Quiet time after the last append before the sync runs.
const SYNC_IDLE: Duration = Duration::from_millis(250);
/// Longest an appended record waits for its sync while appends keep coming.
const SYNC_MAX_DELAY: Duration = Duration::from_millis(1000);

/// A failed append: what went wrong, the error's code (`ENOSPC`, `EIO`, ...) and the file's size afterwards.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AppendFailure {
    pub message: String,
    pub code: String,
    pub after: Option<u64>,
}

/// How an append is synced.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SyncMode {
    /// Synced off the calling thread once appends pause; a file whose last sync failed is flushed here instead.
    Deferred,
    /// Synced before the call returns.
    Flush,
    /// Left to the system.
    Plain,
}

fn code_of(error: &io::Error) -> String {
    match error.kind() {
        ErrorKind::StorageFull => "ENOSPC",
        ErrorKind::PermissionDenied => "EACCES",
        ErrorKind::NotFound => "ENOENT",
        ErrorKind::ReadOnlyFilesystem => "EROFS",
        ErrorKind::QuotaExceeded => "EDQUOT",
        ErrorKind::IsADirectory => "EISDIR",
        ErrorKind::NotADirectory => "ENOTDIR",
        ErrorKind::AlreadyExists => "EEXIST",
        _ => "EIO",
    }
    .to_owned()
}

fn failure(path: &Path, error: &io::Error) -> AppendFailure {
    AppendFailure {
        message: error.to_string(),
        code: code_of(error),
        after: std::fs::metadata(path).ok().map(|meta| meta.len()),
    }
}

#[derive(Default)]
struct SyncState {
    /// Per file: the last append and the deadline of the first unsynced one.
    waiting: HashMap<PathBuf, (Instant, Instant)>,
    failed: HashSet<PathBuf>,
    worker: bool,
    /// Files the worker took off `waiting` and is syncing with the lock released.
    in_flight: usize,
}

struct SyncQueue {
    state: Mutex<SyncState>,
    wake: Condvar,
    /// Signalled when `in_flight` reaches zero.
    idle: Condvar,
}

static QUEUE: LazyLock<SyncQueue> = LazyLock::new(|| SyncQueue {
    state: Mutex::new(SyncState::default()),
    wake: Condvar::new(),
    idle: Condvar::new(),
});

fn locked() -> MutexGuard<'static, SyncState> {
    QUEUE.state.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Syncs `path`; true when it is clean afterwards or gone. A file that cannot be opened cannot be shown clean.
fn sync_file(path: &Path) -> bool {
    match OpenOptions::new().read(true).write(true).open(path) {
        Ok(file) => file.sync_all().is_ok(),
        Err(error) => error.kind() == ErrorKind::NotFound,
    }
}

fn due_at(entry: &(Instant, Instant)) -> Instant {
    (entry.0 + SYNC_IDLE).min(entry.1)
}

fn worker() {
    let queue = &*QUEUE;
    let mut state = locked();
    loop {
        let now = Instant::now();
        let due: Vec<PathBuf> = state
            .waiting
            .iter()
            .filter(|(_, entry)| due_at(entry) <= now)
            .map(|(path, _)| path.clone())
            .collect();
        if due.is_empty() {
            let next = state.waiting.values().map(due_at).min();
            state = match next {
                Some(at) => {
                    queue
                        .wake
                        .wait_timeout(state, at.saturating_duration_since(now))
                        .unwrap_or_else(PoisonError::into_inner)
                        .0
                }
                None => queue
                    .wake
                    .wait(state)
                    .unwrap_or_else(PoisonError::into_inner),
            };
            continue;
        }
        for path in &due {
            state.waiting.remove(path);
        }
        state.in_flight += due.len();
        drop(state);
        let results: Vec<(PathBuf, bool)> = due
            .into_iter()
            .map(|path| (path.clone(), sync_file(&path)))
            .collect();
        state = locked();
        state.in_flight -= results.len();
        for (path, clean) in results {
            if clean {
                state.failed.remove(&path);
            } else {
                state.failed.insert(path);
            }
        }
        if state.in_flight == 0 {
            queue.idle.notify_all();
        }
    }
}

/// Asks for `path` to be synced once appends to it pause. Returns at once.
pub fn schedule_sync(path: &Path) {
    let now = Instant::now();
    let mut state = locked();
    let deadline = state
        .waiting
        .get(path)
        .map_or(now + SYNC_MAX_DELAY, |entry| entry.1);
    state.waiting.insert(path.to_path_buf(), (now, deadline));
    if !state.worker {
        // A refused thread leaves the file waiting: `sync_pending` at exit still syncs it.
        state.worker = std::thread::Builder::new()
            .name("session-sync".to_owned())
            .spawn(worker)
            .is_ok();
    }
    drop(state);
    QUEUE.wake.notify_one();
}

/// Whether the last deferred sync of `path` failed: its next append must flush synchronously.
#[must_use]
pub fn sync_failed(path: &Path) -> bool {
    locked().failed.contains(path)
}

/// A synchronous flush of `path` succeeded: deferred syncs may be used again.
pub fn sync_recovered(path: &Path) {
    locked().failed.remove(path);
}

/// Syncs now, on this thread, every file with appends not yet synced (waiting, or a previous sync failed), and waits
/// for the syncs the worker has begun. For the moment the process exits.
pub fn sync_pending() {
    let files: HashSet<PathBuf> = {
        let mut state = locked();
        while state.in_flight > 0 {
            state = QUEUE
                .idle
                .wait(state)
                .unwrap_or_else(PoisonError::into_inner);
        }
        let mut files: HashSet<PathBuf> = state.waiting.keys().cloned().collect();
        files.extend(state.failed.iter().cloned());
        state.waiting.clear();
        files
    };
    for path in files {
        let clean = sync_file(&path);
        let mut state = locked();
        if clean {
            state.failed.remove(&path);
        } else {
            state.failed.insert(path);
        }
    }
}

fn write_all(path: &Path, text: &str, flush: bool) -> io::Result<()> {
    let mut options = OpenOptions::new();
    options.append(true).create(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(path)?;
    file.write_all(text.as_bytes())?;
    if flush {
        file.sync_all()?;
    }
    Ok(())
}

/// Appends `text` to `path` as `mode` says.
///
/// # Errors
/// The failure of the write (or of the flush), with the file's size after it.
pub fn append(path: &Path, text: &str, mode: SyncMode) -> Result<(), AppendFailure> {
    let result = match mode {
        SyncMode::Plain => write_all(path, text, false),
        SyncMode::Flush => write_all(path, text, true).inspect(|()| sync_recovered(path)),
        SyncMode::Deferred => {
            if sync_failed(path) {
                write_all(path, text, true).inspect(|()| sync_recovered(path))
            } else {
                write_all(path, text, false).inspect(|()| schedule_sync(path))
            }
        }
    };
    result.map_err(|error| failure(path, &error))
}

/// Creates `path`, which must not exist, with `text` as its whole content, readable by its owner only, and syncs it
/// before returning.
///
/// # Errors
/// The failure of the create, the write or the sync (`EEXIST` when the file exists).
pub fn create_new(path: &Path, text: &str) -> Result<(), AppendFailure> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let result = options.open(path).and_then(|mut file| {
        file.write_all(text.as_bytes())?;
        file.sync_all()
    });
    result.map_err(|error| failure(path, &error))
}

/// What the end of a file holds after a failed append of `line`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OwnTail {
    /// Not provably the failed append's bytes: another writer changed the file, or it holds something else.
    Foreign,
    /// Part of the line landed.
    Fragment,
    /// The whole line landed, newline included.
    Landed,
    /// The whole line landed, only its newline (or flush) is missing.
    Unterminated,
}

/// Tells what the bytes in `[from, after)` of `path` are, when its size is still `after`.
///
/// # Errors
/// The file cannot be read.
pub fn own_tail(path: &Path, from: u64, after: u64, line: &str) -> io::Result<OwnTail> {
    let mut file = File::open(path)?;
    let size = file.metadata()?.len();
    if size != after || after < from {
        return Ok(OwnTail::Foreign);
    }
    let expected = line.as_bytes();
    let length = usize::try_from(after - from).unwrap_or(usize::MAX);
    if length == 0 || length > expected.len() {
        return Ok(OwnTail::Foreign);
    }
    file.seek(SeekFrom::Start(from))?;
    let mut written = vec![0; length];
    file.read_exact(&mut written)?;
    if written != expected[..length] {
        return Ok(OwnTail::Foreign);
    }
    if length + 1 < expected.len() {
        return Ok(OwnTail::Fragment);
    }
    Ok(if written.last() == Some(&b'\n') {
        OwnTail::Landed
    } else {
        OwnTail::Unterminated
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn appends_and_syncs_after_the_file_goes_quiet() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("s.jsonl");
        append(&file, "{}\n", SyncMode::Deferred).unwrap();
        append(&file, "{}\n", SyncMode::Deferred).unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "{}\n{}\n");
        assert!(!sync_failed(&file));
        sync_pending();
        assert!(!sync_failed(&file));
    }

    #[test]
    fn sync_pending_waits_for_a_sync_the_worker_has_begun() {
        locked().in_flight += 1;
        let finisher = std::thread::spawn(|| {
            std::thread::sleep(Duration::from_millis(150));
            let mut state = locked();
            state.in_flight -= 1;
            if state.in_flight == 0 {
                QUEUE.idle.notify_all();
            }
        });
        let started = Instant::now();
        sync_pending();
        let waited = started.elapsed();
        finisher.join().unwrap();
        assert!(
            waited >= Duration::from_millis(100),
            "returned after {waited:?}"
        );
    }

    #[test]
    fn a_failed_sync_marks_the_file_until_a_flush_recovers_it() {
        let dir = tempfile::tempdir().unwrap();
        // A directory cannot be opened for writing: the sync fails and the mark stays.
        schedule_sync(dir.path());
        sync_pending();
        assert!(sync_failed(dir.path()));
        sync_recovered(dir.path());
        assert!(!sync_failed(dir.path()));
        // A file that is gone has nothing left to sync.
        let gone = dir.path().join("gone.jsonl");
        schedule_sync(&gone);
        sync_pending();
        assert!(!sync_failed(&gone));
    }

    fn is_waiting(path: &Path) -> bool {
        locked().waiting.contains_key(path)
    }

    #[test]
    fn syncs_once_appends_pause_and_within_the_longest_delay_while_they_do_not() {
        let dir = tempfile::tempdir().unwrap();
        let quiet = dir.path().join("quiet.jsonl");
        std::fs::write(&quiet, "{}\n").unwrap();
        schedule_sync(&quiet);
        assert!(is_waiting(&quiet));
        std::thread::sleep(Duration::from_millis(500));
        assert!(!is_waiting(&quiet));

        let busy = dir.path().join("busy.jsonl");
        std::fs::write(&busy, "{}\n").unwrap();
        let mut taken = false;
        for round in 0..14 {
            // Appends every 100 ms never pause for the idle time: only the longest delay can have taken the file.
            taken |= round > 0 && !is_waiting(&busy);
            schedule_sync(&busy);
            std::thread::sleep(Duration::from_millis(100));
        }
        assert!(taken);
    }

    #[test]
    fn creates_a_new_file_once() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("s.jsonl");
        create_new(&file, "{}\n").unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "{}\n");
        assert_eq!(create_new(&file, "x").unwrap_err().code, "EEXIST");
    }

    #[test]
    fn a_failed_append_reports_its_code_and_the_size_left() {
        let dir = tempfile::tempdir().unwrap();
        let failure = append(dir.path(), "x", SyncMode::Plain).unwrap_err();
        assert_eq!(failure.code, "EISDIR");
    }

    #[test]
    fn tells_a_landed_tail_from_a_fragment_and_a_foreign_one() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("s.jsonl");
        std::fs::write(&file, "ab").unwrap();
        let line = "abcdef\n";
        assert_eq!(own_tail(&file, 0, 2, line).unwrap(), OwnTail::Fragment);
        std::fs::write(&file, "abcdef").unwrap();
        assert_eq!(own_tail(&file, 0, 6, line).unwrap(), OwnTail::Unterminated);
        std::fs::write(&file, "abcdef\n").unwrap();
        assert_eq!(own_tail(&file, 0, 7, line).unwrap(), OwnTail::Landed);
        assert_eq!(own_tail(&file, 0, 8, line).unwrap(), OwnTail::Foreign);
        std::fs::write(&file, "xyz").unwrap();
        assert_eq!(own_tail(&file, 0, 3, line).unwrap(), OwnTail::Foreign);
    }

    #[cfg(unix)]
    #[test]
    fn append_creates_owner_only_file_on_unix() -> Result<(), Box<dyn std::error::Error>> {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir()?;
        let file = dir.path().join("newly_appended.jsonl");
        append(&file, "{}\n", SyncMode::Plain).map_err(|e| e.message)?;
        let mode = std::fs::metadata(&file)?.permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        Ok(())
    }
}
