//! The opt-in debug log (`--debug-log <path>`, passed by the bridge when `OCTOCODE_TUI_DEBUG_LOG` is set; WIRE.md 1).
//!
//! It records what the client drops without a word: a frame of an unknown type, an event of another session, a
//! response nobody waits for, an event of an unknown type. One line per drop, `<unix ms> <kind> key=value ...`, with
//! kinds, ids and sizes only, never message text. Off unless the host names a file: this module reads no settings and
//! decides no policy. Lines are written by a thread of their own, so the event loop only queues a string.

use std::fmt::Write as _;
use std::io::Write;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, SyncSender, TrySendError, sync_channel};
use std::sync::{Arc, OnceLock, mpsc};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

/// Lines queued for the writer; a drop past this many is counted and reported, not waited for.
const QUEUE: usize = 4_096;
/// The longest value written, in characters.
const MAX_VALUE: usize = 96;

enum Message {
    Line(String),
    /// Answered once every line queued before it is written.
    Flush(mpsc::Sender<()>),
}

struct Sink {
    tx: SyncSender<Message>,
    overflow: Arc<AtomicU64>,
}

/// A handle that records drops; the default records nothing. Clones share one file.
#[derive(Clone, Default)]
pub struct DebugLog {
    sink: Option<Arc<Sink>>,
}

impl std::fmt::Debug for DebugLog {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("DebugLog")
            .field("enabled", &self.enabled())
            .finish()
    }
}

/// `value` on one line, without control characters, cut to `MAX_VALUE` characters.
fn clean(value: &str) -> String {
    let mut out: String = value
        .chars()
        .take(MAX_VALUE)
        .map(|ch| {
            if ch.is_control() || ch == ' ' {
                '_'
            } else {
                ch
            }
        })
        .collect();
    if value.chars().nth(MAX_VALUE).is_some() {
        out.push('…');
    }
    out
}

static START: OnceLock<Instant> = OnceLock::new();

/// Marks the process start; `main` calls it first, and a later call changes nothing.
pub fn mark_start() {
    START.get_or_init(Instant::now);
}

/// Milliseconds since `mark_start`, for the startup timing lines.
pub fn since_start_ms() -> u128 {
    START.get_or_init(Instant::now).elapsed().as_millis()
}

fn now_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis())
}

fn write_loop(mut out: Box<dyn Write + Send>, rx: Receiver<Message>, overflow: &AtomicU64) {
    for message in rx {
        match message {
            Message::Line(line) => {
                let _ = writeln!(out, "{line}");
                let dropped = overflow.swap(0, Ordering::Relaxed);
                if dropped > 0 {
                    let _ = writeln!(out, "{} log.overflow dropped={dropped}", now_ms());
                }
            }
            Message::Flush(done) => {
                let _ = out.flush();
                let _ = done.send(());
            }
        }
    }
    let _ = out.flush();
}

impl DebugLog {
    /// Appends to `path`, created private to the user. An error (no such folder, no permission) leaves the log off.
    pub fn open(path: &Path) -> std::io::Result<Self> {
        let mut options = std::fs::OpenOptions::new();
        options.create(true).append(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            options.mode(0o600);
        }
        let file = options.open(path)?;
        Ok(Self::to_writer(Box::new(std::io::BufWriter::new(file))))
    }

    /// Records to `out` through a writer thread.
    pub fn to_writer(out: Box<dyn Write + Send>) -> Self {
        let (tx, rx) = sync_channel(QUEUE);
        let overflow = Arc::new(AtomicU64::new(0));
        let counter = Arc::clone(&overflow);
        std::thread::spawn(move || write_loop(out, rx, &counter));
        Self {
            sink: Some(Arc::new(Sink { tx, overflow })),
        }
    }

    pub fn enabled(&self) -> bool {
        self.sink.is_some()
    }

    /// Queues one line for `kind`. `fields` runs only when the log is on, so a size or an id costs nothing otherwise.
    pub fn record(&self, kind: &str, fields: impl FnOnce() -> Vec<(&'static str, String)>) {
        let Some(sink) = &self.sink else { return };
        let mut line = format!("{} {kind}", now_ms());
        for (key, value) in fields() {
            let _ = write!(line, " {key}={}", clean(&value));
        }
        if let Err(TrySendError::Full(_)) = sink.tx.try_send(Message::Line(line)) {
            sink.overflow.fetch_add(1, Ordering::Relaxed);
        }
    }

    /// Waits until every line recorded so far is written; the event loop calls it once, as the client exits.
    pub fn flush(&self) {
        let Some(sink) = &self.sink else { return };
        let (done, wait) = mpsc::channel();
        if sink.tx.send(Message::Flush(done)).is_ok() {
            let _ = wait.recv();
        }
    }
}

/// A log into memory, for tests that read what was recorded.
#[cfg(test)]
pub mod testing {
    use std::sync::Mutex;

    use super::*;

    #[derive(Clone, Default)]
    pub struct Shared(Arc<Mutex<Vec<u8>>>);

    impl Write for Shared {
        fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
            self.0.lock().expect("lock").extend_from_slice(buf);
            Ok(buf.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    /// A log and the lines it wrote so far (after `DebugLog::flush`).
    pub fn capture() -> (DebugLog, impl Fn() -> Vec<String>) {
        let shared = Shared::default();
        let log = DebugLog::to_writer(Box::new(shared.clone()));
        (log, move || lines(&shared))
    }

    pub fn lines(shared: &Shared) -> Vec<String> {
        String::from_utf8(shared.0.lock().expect("lock").clone())
            .expect("utf8")
            .lines()
            .map(str::to_string)
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::testing::{Shared, lines};
    use super::*;

    #[test]
    fn a_record_is_one_line_with_its_kind_and_cleaned_fields() {
        let shared = Shared::default();
        let log = DebugLog::to_writer(Box::new(shared.clone()));
        log.record("frame.unknown", || {
            vec![("type", "a b\nc".to_string()), ("bytes", "12".to_string())]
        });
        log.flush();
        let written = lines(&shared);
        assert_eq!(written.len(), 1, "{written:?}");
        assert!(
            written[0].ends_with(" frame.unknown type=a_b_c bytes=12"),
            "{}",
            written[0]
        );
    }

    #[test]
    fn a_long_value_is_cut_and_a_disabled_log_never_runs_its_fields() {
        let shared = Shared::default();
        let log = DebugLog::to_writer(Box::new(shared.clone()));
        log.record("x", || vec![("id", "z".repeat(500))]);
        log.flush();
        assert!(lines(&shared)[0].chars().count() < 160);
        let off = DebugLog::default();
        off.record("x", || panic!("evaluated while off"));
        off.flush();
        assert!(!off.enabled());
    }

    #[test]
    fn open_appends_to_a_private_file_and_fails_on_a_missing_folder() {
        let dir = std::env::temp_dir().join(format!("octocode-debug-log-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("dir");
        let path = dir.join("tui.log");
        let log = DebugLog::open(&path).expect("open");
        log.record("a", Vec::new);
        log.record("b", Vec::new);
        log.flush();
        let text = std::fs::read_to_string(&path).expect("read");
        assert_eq!(text.lines().count(), 2, "{text}");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = std::fs::metadata(&path).expect("meta").permissions().mode();
            assert_eq!(mode & 0o077, 0, "{mode:o}");
        }
        assert!(DebugLog::open(&dir.join("missing").join("x.log")).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
