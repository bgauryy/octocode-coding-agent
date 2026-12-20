//! The terminal's output queue: every byte for the terminal goes through one
//! writer thread, so the event loop never blocks on a terminal that stopped reading (a paused tmux pane, a stalled SSH
//! link), and the frame pacing can see how much is still queued.
//!
//! A fullscreen frame replaces the one before it, so once the queue passes the frame cap
//! (`settings.frameQueueLimitBytes`) new frames are dropped, never inline, mode or restore bytes (`Kind::Essential`). The
//! decoration (tab title, progress, OSC 52 copy) is the latest of each kind only: a newer one replaces an older one
//! that has not been written yet, so a terminal that stopped reading holds at most one of each. When the queue
//! drains after a drop, `recover` asks for a full repaint. A write error (the terminal hung up) stops
//! writing; queued bytes are then dropped. Before the queue starts, and in tests, writes go straight to stdout.

use std::collections::VecDeque;
use std::io::{self, Write};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

use tokio::sync::mpsc;

/// Upper bound on one batched stdout write before flushing, coalescing bursts into one syscall while keeping latency low.
const WRITE_BATCH_BYTES: usize = 256 * 1024;
/// Scratch batch capacity retained by the writer thread across bursts.
const WRITE_BATCH_RETAIN_CAP: usize = 64 * 1024;
/// Default frame queue byte cap when `settings.frameQueueLimitBytes` is unset (`4 MiB`).
pub const DEFAULT_FRAME_CAP: usize = 4 * 1024 * 1024;
/// Hard ceiling on queued `Kind::Essential` bytes so a stalled PTY cannot OOM (`16 MiB`).
pub const ESSENTIAL_QUEUE_CAP: usize = 16 * 1024 * 1024;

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
enum QueuedMessage {
    Frame(Vec<u8>),
    Essential(Vec<u8>),
    /// A decoration slot was filled: write whatever the slots hold.
    Decoration,
}

#[derive(Default)]
struct QueueState {
    messages: VecDeque<QueuedMessage>,
    /// Bytes currently queued in `messages` (excluding decoration slots and in-flight writes).
    queued_bytes: usize,
    /// The decoration waiting to be written, one slot per kind (counted in `pending`).
    slots: [Option<Vec<u8>>; 3],
    /// True once all `Output` handles have been dropped so the writer thread exits cleanly.
    closed: bool,
}

impl std::fmt::Debug for QueueState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("QueueState")
            .field("messages", &self.messages.len())
            .field("queued_bytes", &self.queued_bytes)
            .field("closed", &self.closed)
            .finish()
    }
}

#[derive(Debug, Default)]
struct Shared {
    /// Bytes queued and not yet written.
    pending: AtomicUsize,
    /// Queued bytes past which frames are dropped; 0 falls back to `DEFAULT_FRAME_CAP`.
    cap: AtomicUsize,
    /// A frame or essential chunk was dropped since the queue last drained.
    dropped: AtomicBool,
    /// A write failed: the terminal is gone.
    broken: AtomicBool,
    /// Byte-accounted FIFO queue and decoration slots, signaled via `queue_cv`.
    queue: Mutex<QueueState>,
    queue_cv: Condvar,
    /// Notified when `pending` hits 0 or `broken` becomes true so `drain` wakes immediately without sleeping.
    drain_lock: Mutex<()>,
    drain_cv: Condvar,
}

impl Shared {
    fn lock_queue(&self) -> std::sync::MutexGuard<'_, QueueState> {
        self.queue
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

#[derive(Debug)]
struct OutputInner {
    shared: Arc<Shared>,
}

impl Drop for OutputInner {
    fn drop(&mut self) {
        let mut state = self.shared.lock_queue();
        state.closed = true;
        self.shared.queue_cv.notify_all();
    }
}

/// The queue's handle.
#[derive(Debug, Clone)]
pub struct Output {
    inner: Arc<OutputInner>,
}

static QUEUE: OnceLock<Output> = OnceLock::new();

impl Output {
    /// A queue writing to `sink` on its own thread; `recover` hears when the queue drained after dropped frames.
    pub fn start(
        mut sink: impl Write + Send + 'static,
        recover: mpsc::Sender<()>,
    ) -> io::Result<Self> {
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
                        QueuedMessage::Decoration
                    } else {
                        let mut state = thread_shared.lock_queue();
                        loop {
                            if let Some(message) = state.messages.pop_front() {
                                if let QueuedMessage::Frame(ref bytes)
                                | QueuedMessage::Essential(ref bytes) = message
                                {
                                    state.queued_bytes =
                                        state.queued_bytes.saturating_sub(bytes.len());
                                }
                                break message;
                            }
                            if state.closed {
                                drop(state);
                                thread_shared.broken.store(true, Ordering::Release);
                                thread_shared.notify_drained();
                                return;
                            }
                            state = thread_shared
                                .queue_cv
                                .wait(state)
                                .unwrap_or_else(std::sync::PoisonError::into_inner);
                        }
                    };
                    match first {
                        QueuedMessage::Frame(bytes) | QueuedMessage::Essential(bytes) => {
                            batch.extend_from_slice(&bytes);
                            // Coalesce consecutive immediately-queued byte chunks into one `write_all` + `flush`.
                            // Leave `Decoration` slots untouched until after this write completes so a stalled
                            // terminal keeps collapsing repeated decorations in place.
                            {
                                let mut state = thread_shared.lock_queue();
                                while batch.len() < WRITE_BATCH_BYTES {
                                    match state.messages.front() {
                                        Some(
                                            QueuedMessage::Frame(_) | QueuedMessage::Essential(_),
                                        ) => {
                                            if let Some(
                                                QueuedMessage::Frame(next)
                                                | QueuedMessage::Essential(next),
                                            ) = state.messages.pop_front()
                                            {
                                                state.queued_bytes =
                                                    state.queued_bytes.saturating_sub(next.len());
                                                batch.extend_from_slice(&next);
                                            }
                                        }
                                        Some(QueuedMessage::Decoration) => {
                                            let _ = state.messages.pop_front();
                                            deferred_decor = true;
                                            break;
                                        }
                                        None => break,
                                    }
                                }
                            }
                            flush_batch(&mut batch);
                        }
                        QueuedMessage::Decoration => {
                            {
                                let mut state = thread_shared.lock_queue();
                                for decor in Decor::ALL {
                                    if let Some(bytes) = state.slots[decor.slot()].take() {
                                        batch.extend_from_slice(&bytes);
                                    }
                                }
                            }
                            flush_batch(&mut batch);
                        }
                    }
                }
            })?;
        Ok(Self {
            inner: Arc::new(OutputInner { shared }),
        })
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

    /// Queues `bytes`; false when a frame was dropped at the cap or an essential write exceeded `ESSENTIAL_QUEUE_CAP`.
    /// An empty queue takes one frame of any size.
    pub fn write(&self, bytes: Vec<u8>, kind: Kind) -> bool {
        if bytes.is_empty() {
            return true;
        }
        if let Kind::Decoration(decor) = kind {
            return self.write_decoration(decor, bytes);
        }
        let shared = &self.inner.shared;
        if shared.broken.load(Ordering::Acquire) {
            return false;
        }
        if kind == Kind::Frame {
            let cap = self.cap().unwrap_or(DEFAULT_FRAME_CAP);
            let pending = shared.pending.load(Ordering::Acquire);
            if pending > 0 && pending.saturating_add(bytes.len()) > cap {
                shared.dropped.store(true, Ordering::Release);
                // The writer may have drained the queue between the check and the mark, and so never sees the mark:
                // then nothing would ask for the repaint. Whoever takes the mark back first acts on it: the writer by
                // asking for a repaint, this call by queueing the frame after all.
                if shared.pending.load(Ordering::Acquire) > 0
                    || !shared.dropped.swap(false, Ordering::AcqRel)
                {
                    return false;
                }
            }
            let len = bytes.len();
            let mut state = shared.lock_queue();
            if state.closed {
                return false;
            }
            shared.pending.fetch_add(len, Ordering::AcqRel);
            state.queued_bytes = state.queued_bytes.saturating_add(len);
            state.messages.push_back(QueuedMessage::Frame(bytes));
            shared.queue_cv.notify_one();
            return true;
        }

        // `Kind::Essential`: cap/coalesce queued bytes at `ESSENTIAL_QUEUE_CAP` so a stalled PTY cannot OOM.
        let len = bytes.len();
        if len > ESSENTIAL_QUEUE_CAP {
            shared.dropped.store(true, Ordering::Release);
            return false;
        }
        let mut state = shared.lock_queue();
        if state.closed {
            return false;
        }
        if state.queued_bytes.saturating_add(len) > ESSENTIAL_QUEUE_CAP {
            // Evict queued frames first before touching older essential chunks.
            let mut evicted = 0usize;
            state.messages.retain(|msg| match msg {
                QueuedMessage::Frame(frame) => {
                    evicted += frame.len();
                    false
                }
                QueuedMessage::Essential(_) | QueuedMessage::Decoration => true,
            });
            if evicted > 0 {
                state.queued_bytes = state.queued_bytes.saturating_sub(evicted);
                shared.pending.fetch_sub(evicted, Ordering::AcqRel);
                shared.dropped.store(true, Ordering::Release);
            }
            while state.queued_bytes.saturating_add(len) > ESSENTIAL_QUEUE_CAP {
                let Some(pos) = state
                    .messages
                    .iter()
                    .position(|msg| matches!(msg, QueuedMessage::Essential(_)))
                else {
                    break;
                };
                if let Some(QueuedMessage::Essential(old)) = state.messages.remove(pos) {
                    state.queued_bytes = state.queued_bytes.saturating_sub(old.len());
                    shared.pending.fetch_sub(old.len(), Ordering::AcqRel);
                    shared.dropped.store(true, Ordering::Release);
                }
            }
        }
        shared.pending.fetch_add(len, Ordering::AcqRel);
        state.queued_bytes = state.queued_bytes.saturating_add(len);
        // Coalesce consecutive small essential chunks while queued to limit VecDeque node growth.
        if let Some(QueuedMessage::Essential(prev)) = state.messages.back_mut()
            && prev.len().saturating_add(len) <= WRITE_BATCH_BYTES
        {
            prev.extend_from_slice(&bytes);
        } else {
            state.messages.push_back(QueuedMessage::Essential(bytes));
        }
        shared.queue_cv.notify_one();
        true
    }

    /// Fills the `decor` slot, replacing what it still holds; the writer is woken only when the slot was empty.
    fn write_decoration(&self, decor: Decor, bytes: Vec<u8>) -> bool {
        let shared = &self.inner.shared;
        if shared.broken.load(Ordering::Acquire) {
            return false;
        }
        let added = bytes.len();
        let mut state = shared.lock_queue();
        if state.closed {
            return false;
        }
        shared.pending.fetch_add(added, Ordering::AcqRel);
        let replaced = state.slots[decor.slot()].replace(bytes);
        if let Some(old) = &replaced {
            shared.pending.fetch_sub(old.len(), Ordering::AcqRel);
        }
        if replaced.is_none() {
            state.messages.push_back(QueuedMessage::Decoration);
            shared.queue_cv.notify_one();
        }
        true
    }

    /// Bytes queued and not yet written.
    pub fn pending(&self) -> usize {
        self.inner.shared.pending.load(Ordering::Acquire)
    }

    /// The frame cap (`None` uses `DEFAULT_FRAME_CAP`).
    pub fn set_cap(&self, cap: Option<u64>) {
        let cap = cap.map_or(0, |cap| usize::try_from(cap).unwrap_or(usize::MAX));
        self.inner.shared.cap.store(cap, Ordering::Relaxed);
    }

    pub fn cap(&self) -> Option<usize> {
        Some(self.inner.shared.cap.load(Ordering::Relaxed)).filter(|cap| *cap > 0)
    }

    /// Waits until everything queued was written, at most `budget`; whether it was.
    pub fn drain(&self, budget: Duration) -> bool {
        let shared = &self.inner.shared;
        let deadline = Instant::now() + budget;
        let mut guard = shared
            .drain_lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        while self.pending() > 0 && !shared.broken.load(Ordering::Acquire) {
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                return false;
            };
            let (next, wait) = shared
                .drain_cv
                .wait_timeout(guard, remaining)
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            guard = next;
            if wait.timed_out() && self.pending() > 0 && !shared.broken.load(Ordering::Acquire) {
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

/// How many essential writes were made: bytes outside frames that may move the cursor or change the screen.
static ESSENTIAL_WRITES: AtomicUsize = AtomicUsize::new(0);

/// The count of essential writes so far; a frame may be skipped as unchanged only while it holds.
pub fn essential_writes() -> usize {
    ESSENTIAL_WRITES.load(Ordering::Relaxed)
}

/// Writes essential bytes in order with everything queued: through the queue once it runs, else straight to stdout.
pub fn write_essential(bytes: &[u8]) -> io::Result<()> {
    ESSENTIAL_WRITES.fetch_add(1, Ordering::Relaxed);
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

/// The most a fresh frame buffer reserves up front.
const FRAME_CAPACITY_MAX: usize = 256 * 1024;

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
        // The next frame is likely as large: start it at this one's size instead of growing from empty.
        let capacity = self.buffer.len().min(FRAME_CAPACITY_MAX);
        std::mem::replace(&mut self.buffer, Vec::with_capacity(capacity))
    }

    /// Takes back a frame's buffer that was not written, keeping the larger capacity for the next frame.
    pub fn recycle(&mut self, mut bytes: Vec<u8>) {
        if self.buffer.is_empty() && bytes.capacity() > self.buffer.capacity() {
            bytes.clear();
            self.buffer = bytes;
        }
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

    #[test]
    fn default_frame_cap_bounds_queued_frames_when_unset() {
        let gate = Gate::default();
        let (recover_tx, _recover) = mpsc::channel(1);
        let output = Output::start(gate.clone(), recover_tx).unwrap();
        assert_eq!(output.cap(), None);
        // First write is accepted into the empty queue; subsequent frames past DEFAULT_FRAME_CAP (4 MiB) are dropped.
        assert!(output.write(vec![b'a'; 3 * 1024 * 1024], Kind::Frame));
        assert!(
            !output.write(vec![b'b'; 2 * 1024 * 1024], Kind::Frame),
            "frames past default 4 MiB cap must be dropped"
        );
        *gate.open.lock().unwrap() = true;
        assert!(output.drain(Duration::from_secs(5)));
    }

    #[test]
    fn essential_queue_cap_bounds_stalled_pty_at_16_mib() {
        let gate = Gate::default();
        let (recover_tx, mut recover) = mpsc::channel(1);
        let output = Output::start(gate.clone(), recover_tx).unwrap();
        // Hold the writer thread on a tiny initial chunk, then flood 24 MiB of essential chunks.
        assert!(output.write(vec![b'i'; 16], Kind::Essential));
        // Wait briefly for the writer thread to pop the first chunk and block inside Gate::write.
        std::thread::sleep(Duration::from_millis(10));
        for _ in 0..24 {
            assert!(output.write(vec![b'e'; 1024 * 1024], Kind::Essential));
        }
        assert!(
            output.pending() <= ESSENTIAL_QUEUE_CAP + 16,
            "pending {} must stay bounded near ESSENTIAL_QUEUE_CAP ({})",
            output.pending(),
            ESSENTIAL_QUEUE_CAP
        );
        *gate.open.lock().unwrap() = true;
        assert!(output.drain(Duration::from_secs(5)));
        let deadline = Instant::now() + Duration::from_secs(5);
        while recover.try_recv().is_err() {
            assert!(Instant::now() < deadline, "eviction must request recovery");
            std::thread::sleep(Duration::from_millis(1));
        }
    }
}
