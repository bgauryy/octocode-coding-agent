//! The terminal's output queue (`packages/tui/src/terminal/output.ts`): every byte for the terminal goes through one
//! writer thread, so the event loop never blocks on a terminal that stopped reading (a paused tmux pane, a stalled SSH
//! link), and the frame pacing can see how much is still queued.
//!
//! A fullscreen frame replaces the one before it, so once the queue passes the frame cap
//! (`settings.frameQueueLimitBytes`) new frames are dropped, never inline, mode or restore bytes (`Kind::Essential`). The
//! decoration (tab title, progress, OSC 52 copy) is the latest of each kind only: a newer one replaces an older one
//! that has not been written yet, so a terminal that stopped reading holds at most one of each. When the queue
//! drains after a drop, `recover` asks for a full repaint. A write error (the terminal hung up) stops
//! writing; queued bytes are then dropped. Before the queue starts, and in tests, writes go straight to stdout.

use std::io::{self, Write};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc as std_mpsc;
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

use tokio::sync::mpsc;

/// Upper bound on one batched stdout write before flushing, coalescing bursts into one syscall while keeping latency low.
const WRITE_BATCH_BYTES: usize = 256 * 1024;
/// Scratch batch capacity retained by the writer thread across bursts.
const WRITE_BATCH_RETAIN_CAP: usize = 64 * 1024;

/// What a write is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// Inline diffs, modes, restore, clears: always written, in order.
    Essential,
    /// A frame: dropped past the frame cap.
    Frame,
    /// Title, progress or a copy: written in order with the rest, but a newer one of the same kind replaces one still
    /// waiting.
    Decoration(Decor),
}

/// The kinds of decoration, one waiting slot each.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decor {
    /// The tab title (OSC 0).
    Title,
    /// The tab progress indicator (OSC 9;4).
    Progress,
    /// A copy through OSC 52.
    Clipboard,
}

impl Decor {
    const ALL: [Self; 3] = [Self::Title, Self::Progress, Self::Clipboard];

    fn slot(self) -> usize {
        match self {
            Self::Title => 0,
            Self::Progress => 1,
            Self::Clipboard => 2,
        }
    }
}

/// What the writer thread is told.
enum Message {
    Bytes(Vec<u8>),
    /// A decoration slot was filled: write whatever the slots hold.
    Decoration,
}

#[derive(Debug, Default)]
struct Shared {
    /// Bytes queued and not yet written.
    pending: AtomicUsize,
    /// Queued bytes past which frames are dropped; 0 keeps every frame.
    cap: AtomicUsize,
    /// A frame was dropped since the queue last drained.
    dropped: AtomicBool,
    /// A write failed: the terminal is gone.
    broken: AtomicBool,
    /// The decoration waiting to be written, one slot per kind (counted in `pending`).
    slots: Mutex<[Option<Vec<u8>>; 3]>,
    /// Notified when `pending` hits 0 or `broken` becomes true so `drain` wakes immediately without sleeping.
    drain_lock: Mutex<()>,
    drain_cv: Condvar,
}

impl Shared {
    fn slots(&self) -> std::sync::MutexGuard<'_, [Option<Vec<u8>>; 3]> {
        self.slots
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn notify_drained(&self) {
        let _guard = self
            .drain_lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.drain_cv.notify_all();
    }
}

/// The queue's handle.
#[derive(Debug, Clone)]
pub struct Output {
    tx: std_mpsc::Sender<Message>,
    shared: Arc<Shared>,
}

static QUEUE: OnceLock<Output> = OnceLock::new();

impl Output {
    /// A queue writing to `sink` on its own thread; `recover` hears when the queue drained after dropped frames.
    pub fn start(
        mut sink: impl Write + Send + 'static,
        recover: mpsc::Sender<()>,
    ) -> io::Result<Self> {
        let (tx, rx) = std_mpsc::channel::<Message>();
        let shared = Arc::new(Shared::default());
        let thread_shared = Arc::clone(&shared);
        std::thread::Builder::new()
            .name("terminal-output".to_string())
            .spawn(move || {
                let mut batch: Vec<u8> = Vec::new();
                let mut flush_batch = |batch: &mut Vec<u8>| {
                    let count = batch.len();
                    if count == 0 {
                        return;
                    }
                    if !thread_shared.broken.load(Ordering::Relaxed)
                        && sink.write_all(batch).and_then(|()| sink.flush()).is_err()
                    {
                        thread_shared.broken.store(true, Ordering::Release);
                    }
                    batch.clear();
                    if batch.capacity() > WRITE_BATCH_RETAIN_CAP {
                        batch.shrink_to(WRITE_BATCH_RETAIN_CAP);
                    }
                    let left = thread_shared
                        .pending
                        .fetch_sub(count, Ordering::AcqRel)
                        .saturating_sub(count);
                    if left == 0 {
                        if thread_shared.dropped.swap(false, Ordering::AcqRel) {
                            let _ = recover.try_send(());
                        }
                        thread_shared.notify_drained();
                    } else if thread_shared.broken.load(Ordering::Acquire) {
                        thread_shared.notify_drained();
                    }
                };
                let mut deferred_decor = false;
                loop {
                    let first = if std::mem::take(&mut deferred_decor) {
                        Message::Decoration
                    } else {
                        match rx.recv() {
                            Ok(message) => message,
                            Err(_) => break,
                        }
                    };
                    match first {
                        Message::Bytes(bytes) => {
                            batch.extend_from_slice(&bytes);
                            // Coalesce consecutive immediately-queued `Bytes` chunks into one `write_all` + `flush`.
                            // Leave `Decoration` slots untouched until after this write completes so a stalled
                            // terminal keeps collapsing repeated decorations in place.
                            while batch.len() < WRITE_BATCH_BYTES {
                                match rx.try_recv() {
                                    Ok(Message::Bytes(next)) => batch.extend_from_slice(&next),
                                    Ok(Message::Decoration) => {
                                        deferred_decor = true;
                                        break;
                                    }
                                    Err(std_mpsc::TryRecvError::Empty)
                                    | Err(std_mpsc::TryRecvError::Disconnected) => break,
                                }
                            }
                            flush_batch(&mut batch);
                        }
                        Message::Decoration => {
                            for decor in Decor::ALL {
                                if let Some(bytes) = thread_shared.slots()[decor.slot()].take() {
                                    batch.extend_from_slice(&bytes);
                                }
                            }
                            flush_batch(&mut batch);
                        }
                    }
                }
                thread_shared.broken.store(true, Ordering::Release);
                thread_shared.notify_drained();
            })?;
        Ok(Self { tx, shared })
    }

    /// Starts the process's queue on stdout (once); later calls return the first queue.
    pub fn install(recover: mpsc::Sender<()>) -> io::Result<&'static Self> {
        if let Some(queue) = QUEUE.get() {
            return Ok(queue);
        }
        let queue = Self::start(io::stdout(), recover)?;
        Ok(QUEUE.get_or_init(|| queue))
    }

    /// Inline diffs move relative to the previous frame. The scheduler gates draws before
    /// encoding, because dropping an encoded diff would leave the cursor out of sync.
    pub fn write_inline(&self, bytes: Vec<u8>) -> bool {
        self.write(bytes, Kind::Essential)
    }

    /// Queues `bytes`; false when a frame was dropped at the cap. An empty queue takes one frame of any size.
    pub fn write(&self, bytes: Vec<u8>, kind: Kind) -> bool {
        if bytes.is_empty() {
            return true;
        }
        if let Kind::Decoration(decor) = kind {
            return self.write_decoration(decor, bytes);
        }
        let cap = self.shared.cap.load(Ordering::Relaxed);
        let pending = self.shared.pending.load(Ordering::Acquire);
        if kind == Kind::Frame && cap > 0 && pending > 0 && pending + bytes.len() > cap {
            self.shared.dropped.store(true, Ordering::Release);
            // The writer may have drained the queue between the check and the mark, and so never sees the mark: then
            // nothing would ask for the repaint. Whoever takes the mark back first acts on it: the writer by asking
            // for a repaint, this call by queueing the frame after all.
            if self.shared.pending.load(Ordering::Acquire) > 0
                || !self.shared.dropped.swap(false, Ordering::AcqRel)
            {
                return false;
            }
        }
        self.shared.pending.fetch_add(bytes.len(), Ordering::AcqRel);
        if let Err(error) = self.tx.send(Message::Bytes(bytes)) {
            if let Message::Bytes(bytes) = error.0 {
                self.shared.pending.fetch_sub(bytes.len(), Ordering::AcqRel);
            }
            return false;
        }
        true
    }

    /// Fills the `decor` slot, replacing what it still holds; the writer is woken only when the slot was empty.
    fn write_decoration(&self, decor: Decor, bytes: Vec<u8>) -> bool {
        let added = bytes.len();
        self.shared.pending.fetch_add(added, Ordering::AcqRel);
        let replaced = self.shared.slots()[decor.slot()].replace(bytes);
        if let Some(old) = &replaced {
            self.shared.pending.fetch_sub(old.len(), Ordering::AcqRel);
        }
        if replaced.is_none() && self.tx.send(Message::Decoration).is_err() {
            if let Some(gone) = self.shared.slots()[decor.slot()].take() {
                self.shared.pending.fetch_sub(gone.len(), Ordering::AcqRel);
            }
            return false;
        }
        true
    }

    /// Bytes queued and not yet written.
    pub fn pending(&self) -> usize {
        self.shared.pending.load(Ordering::Acquire)
    }

    /// The frame cap (`None` keeps every frame).
    pub fn set_cap(&self, cap: Option<u64>) {
        let cap = cap.map_or(0, |cap| usize::try_from(cap).unwrap_or(usize::MAX));
        self.shared.cap.store(cap, Ordering::Relaxed);
    }

    pub fn cap(&self) -> Option<usize> {
        Some(self.shared.cap.load(Ordering::Relaxed)).filter(|cap| *cap > 0)
    }

    /// Waits until everything queued was written, at most `budget`; whether it was.
    pub fn drain(&self, budget: Duration) -> bool {
        let deadline = Instant::now() + budget;
        let mut guard = self
            .shared
            .drain_lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        while self.pending() > 0 && !self.shared.broken.load(Ordering::Acquire) {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                return false;
            };
            let (next, wait) = self
                .shared
                .drain_cv
                .wait_timeout(guard, remaining)
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            guard = next;
            if wait.timed_out() && self.pending() > 0 && !self.shared.broken.load(Ordering::Acquire)
            {
                return false;
            }
        }
        true
    }
}

/// The process's queue, once started.
pub fn queue() -> Option<&'static Output> {
    QUEUE.get()
}

/// Writes essential bytes in order with everything queued: through the queue once it runs, else straight to stdout.
pub fn write_essential(bytes: &[u8]) -> io::Result<()> {
    match queue() {
        Some(queue) => {
            queue.write(bytes.to_vec(), Kind::Essential);
            Ok(())
        }
        None => {
            let mut stdout = io::stdout();
            stdout.write_all(bytes)?;
            stdout.flush()
        }
    }
}

/// Writes one kind of decoration: through the queue it replaces an older one of the same kind that is still waiting,
/// else (before the queue starts) it goes straight to stdout.
pub fn write_decoration(decor: Decor, bytes: &[u8]) -> io::Result<()> {
    match queue() {
        Some(queue) => {
            queue.write(bytes.to_vec(), Kind::Decoration(decor));
            Ok(())
        }
        None => write_essential(bytes),
    }
}

/// Queues a frame's bytes; false when it was dropped at the cap.
pub fn write_frame(bytes: Vec<u8>) -> bool {
    match queue() {
        Some(queue) => queue.write(bytes, Kind::Frame),
        None => write_essential(&bytes).is_ok(),
    }
}

/// The ratatui backend's writer: buffers what a draw writes, kept as one frame while `frame` is set (taken with
/// `take_frame`), else handed to the queue on `flush` as essential bytes (a clear, a cursor change).
#[derive(Debug, Default)]
pub struct QueueWriter {
    buffer: Vec<u8>,
    /// The bytes belong to a frame, taken whole by `take_frame`.
    pub frame: bool,
}

impl QueueWriter {
    /// The frame's bytes; the writer is back to essential writes.
    pub fn take_frame(&mut self) -> Vec<u8> {
        self.frame = false;
        std::mem::take(&mut self.buffer)
    }
}

impl Write for QueueWriter {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.buffer.extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        if self.frame || self.buffer.is_empty() {
            return Ok(());
        }
        let bytes = std::mem::take(&mut self.buffer);
        write_essential(&bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    /// A terminal that reads only when told to.
    #[derive(Clone, Default)]
    struct Gate {
        open: Arc<Mutex<bool>>,
        written: Arc<Mutex<Vec<u8>>>,
    }

    impl Write for Gate {
        fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
            while !self.open.lock().map(|open| *open).unwrap_or(true) {
                std::thread::sleep(Duration::from_millis(1));
            }
            if let Ok(mut written) = self.written.lock() {
                written.extend_from_slice(bytes);
            }
            Ok(bytes.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    #[test]
    fn inline_updates_survive_a_stalled_terminal_crossing_the_cap() {
        use crate::terminal::inline::{InlineScreen, Live, tests::terminal};
        let gate = Gate::default();
        let (tx, _rx) = mpsc::channel(1);
        let output = Output::start(gate.clone(), tx).unwrap();
        let mut screen = InlineScreen::new(10);
        let live = |s: &str| Live {
            rows: vec![s.into()],
            cursor: None,
        };
        let first = screen.frame(&[], &live("old"), true, false).unwrap();
        output.set_cap(Some(first.len() as u64 + 1));
        assert!(output.write_inline(first));
        assert!(output.write_inline(screen.frame(&[], &live("new"), true, false).unwrap()));
        *gate.open.lock().unwrap() = true;
        assert!(output.drain(Duration::from_secs(5)));
        let mut vt = terminal(10);
        vt.process(&gate.written.lock().unwrap());
        assert_eq!(vt.screen().contents(), "new");
    }

    #[test]
    fn frames_past_the_cap_are_dropped_and_a_drain_asks_for_a_repaint() {
        let gate = Gate::default();
        let (recover_tx, mut recover) = mpsc::channel(1);
        let output =
            Output::start(gate.clone(), recover_tx).unwrap_or_else(|error| panic!("{error}"));
        output.set_cap(Some(100));
        // The terminal stopped reading: the first frame waits in the queue.
        assert!(output.write(vec![b'a'; 80], Kind::Frame));
        assert!(!output.write(vec![b'b'; 40], Kind::Frame), "past the cap");
        // Essential bytes are never dropped.
        assert!(output.write(b"\x1b[?25h".to_vec(), Kind::Essential));
        assert!(output.pending() >= 80);
        if let Ok(mut open) = gate.open.lock() {
            *open = true;
        }
        assert!(output.drain(Duration::from_secs(5)));
        let written = gate
            .written
            .lock()
            .map(|bytes| bytes.clone())
            .unwrap_or_default();
        assert_eq!(written.len(), 86);
        assert!(!written.contains(&b'b'));
        let deadline = Instant::now() + Duration::from_secs(5);
        while recover.try_recv().is_err() {
            assert!(Instant::now() < deadline, "no repaint asked for");
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    #[test]
    fn a_stalled_terminal_holds_one_of_each_decoration_and_every_essential_byte() {
        let gate = Gate::default();
        let (recover_tx, _recover) = mpsc::channel(1);
        let output =
            Output::start(gate.clone(), recover_tx).unwrap_or_else(|error| panic!("{error}"));
        // The terminal stopped reading with the first write in flight.
        assert!(output.write(b"\x1b[?1049h".to_vec(), Kind::Essential));
        let mut sent = 0usize;
        for n in 0..2_000 {
            let title = format!("\x1b]0;title {n}\x07").into_bytes();
            let progress = format!("\x1b]9;4;3;{n}\x07").into_bytes();
            let copy = format!("\x1b]52;c;{}\x07", "A".repeat(1_000 + n % 7)).into_bytes();
            sent += title.len() + progress.len() + copy.len();
            output.write(title, Kind::Decoration(Decor::Title));
            output.write(progress, Kind::Decoration(Decor::Progress));
            output.write(copy, Kind::Decoration(Decor::Clipboard));
        }
        assert!(output.write(b"\x1b[?1049l".to_vec(), Kind::Essential));
        let held = output.pending();
        eprintln!("stalled, {sent} decoration bytes offered: {held} bytes pending");
        assert!(
            held < 1_200 + 64 + 20,
            "one of each, not all of them: {held}"
        );
        if let Ok(mut open) = gate.open.lock() {
            *open = true;
        }
        assert!(output.drain(Duration::from_secs(5)));
        let written = gate
            .written
            .lock()
            .map(|bytes| String::from_utf8_lossy(&bytes).into_owned())
            .unwrap_or_default();
        assert!(
            written.contains("\x1b[?1049h"),
            "restore and mode bytes stay"
        );
        assert!(
            written.ends_with("\x1b[?1049l"),
            "restore is last: {written:?}"
        );
        assert!(
            written.contains("title 1999\x07"),
            "the latest title is written"
        );
        assert!(
            written.contains("\x1b]9;4;3;1999\x07"),
            "the latest progress is written"
        );
        assert!(
            !written.contains("title 5\x07"),
            "older titles were replaced"
        );
        assert_eq!(written.matches("\x1b]52;").count(), 1, "one copy");
        assert_eq!(output.pending(), 0);
    }

    #[test]
    fn decoration_is_written_in_order_when_the_terminal_keeps_up() {
        let gate = Gate {
            open: Arc::new(Mutex::new(true)),
            ..Gate::default()
        };
        let (recover_tx, _recover) = mpsc::channel(1);
        let output =
            Output::start(gate.clone(), recover_tx).unwrap_or_else(|error| panic!("{error}"));
        output.write(b"a".to_vec(), Kind::Essential);
        output.write(b"T".to_vec(), Kind::Decoration(Decor::Title));
        assert!(output.drain(Duration::from_secs(5)));
        output.write(b"b".to_vec(), Kind::Essential);
        assert!(output.drain(Duration::from_secs(5)));
        let written = gate
            .written
            .lock()
            .map(|bytes| bytes.clone())
            .unwrap_or_default();
        assert_eq!(written, b"aTb");
    }

    #[test]
    fn an_empty_queue_takes_one_frame_of_any_size() {
        let gate = Gate {
            open: Arc::new(Mutex::new(true)),
            ..Gate::default()
        };
        let (recover_tx, _recover) = mpsc::channel(1);
        let output = Output::start(gate, recover_tx).unwrap_or_else(|error| panic!("{error}"));
        output.set_cap(Some(10));
        assert!(output.write(vec![b'x'; 50], Kind::Frame));
        assert!(output.drain(Duration::from_secs(5)));
    }
}
