//! `FrameRequester`: a cloneable handle that schedules the next draw, paced to a frame cap (120 fps) with
//! shorter waits for streaming text. Requests merge into the earliest deadline and a
//! draw notification is sent when it passes; with no request pending the scheduler sleeps on its channel (no wakeups
//! when idle).
//!
//! The kinds of request:
//! - keys (`schedule_frame`) draw at once, capped at `MAX_FPS`;
//! - pointer input (`schedule_pointer`) draws at `POINTER_FPS` from the last frame's start;
//! - streamed content (`schedule_stream`) draws no sooner than `STREAM_INTERVAL` after the last frame's write ended
//!   (`drawn`), so a fast stream paints about 40 frames a second, the last chunk of a burst on its own timer;
//! - a deadline (`schedule_frame_in`): animation steps, the resize debounce, layer timeouts.
//!
//! The output gate (`Gate`): while more than `HIGH_WATER` bytes are queued for the terminal, frames wait (retrying every
//! `RETRY`) until the queue falls under `LOW_WATER`; pointer frames wait the same way.

use std::sync::Arc;
#[cfg(test)]
use std::sync::{Mutex, PoisonError};
use std::time::Duration;

#[cfg(test)]
use tokio::sync::{Notify, mpsc};
use tokio::time::Instant;
#[cfg(test)]
use tokio::time::sleep_until;

/// The draw rate cap.
pub const MAX_FPS: u32 = 120;
/// Pointer frames per second (`interactiveFps`).
pub const POINTER_FPS: u32 = 60;
/// The least time between streamed frames, from the end of the last frame's write (`MIN_RENDER_INTERVAL_MS`).
pub const STREAM_INTERVAL: Duration = Duration::from_millis(25);
/// The least time between streamed frames while the terminal is unfocused.
pub const UNFOCUSED_STREAM_INTERVAL: Duration = Duration::from_millis(250);
/// Queued output that holds frames back (`highWaterBytes`).
pub const HIGH_WATER: usize = 256 * 1024;
/// Queued output under which held frames go again (`lowWaterBytes`).
pub const LOW_WATER: usize = 128 * 1024;
/// How soon a held frame tries again (`retryMs`).
pub const RETRY: Duration = Duration::from_millis(10);

/// The output queue as the gate reads it: bytes still queued, and the frame cap.
pub type Gate = Arc<dyn Fn() -> (usize, Option<usize>) + Send + Sync>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Request {
    Now,
    Pointer,
    Stream,
    At(Instant),
}

/// Scheduling interface shared by `InlineFrameDriver` (production single-thread loop) and `FrameRequester` (tests).
pub trait FrameSchedule {
    fn schedule_frame(&mut self);
    fn schedule_frame_in(&mut self, delay: Duration);
    fn schedule_resize_in(&mut self, delay: Duration) {
        self.schedule_frame_in(delay);
    }
}

#[cfg(test)]
#[derive(Debug, Default)]
struct Pending {
    now: Option<Instant>,
    pointer: Option<Instant>,
    stream: Option<Instant>,
    at: Option<Instant>,
    drawn: Option<Instant>,
    closed: bool,
}

#[cfg(test)]
impl Pending {
    fn has_work(&self) -> bool {
        self.now.is_some()
            || self.pointer.is_some()
            || self.stream.is_some()
            || self.at.is_some()
            || self.drawn.is_some()
    }
}

#[cfg(test)]
#[derive(Debug)]
struct Shared {
    pending: Mutex<Pending>,
    notify: Notify,
}

#[cfg(test)]
impl Shared {
    fn new() -> Self {
        Self {
            pending: Mutex::new(Pending::default()),
            notify: Notify::new(),
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Pending> {
        self.pending.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

#[cfg(test)]
#[derive(Debug)]
struct RequesterInner {
    shared: Arc<Shared>,
}

#[cfg(test)]
impl Drop for RequesterInner {
    fn drop(&mut self) {
        self.shared.lock().closed = true;
        self.shared.notify.notify_one();
    }
}

/// Schedules draws in O(1) memory regardless of request burst rate.
#[cfg(test)]
#[derive(Debug, Clone)]
pub struct FrameRequester {
    inner: Arc<RequesterInner>,
}

#[cfg(test)]
impl FrameRequester {
    /// A requester without an output gate, and the bounded receiver that gets one `()` per due frame.
    #[cfg(test)]
    pub fn start() -> (Self, mpsc::Receiver<()>) {
        Self::start_gated(Arc::new(|| (0, None)))
    }

    /// A requester whose frames wait at the output gate `gate`.
    #[cfg(test)]
    pub fn start_gated(gate: Gate) -> (Self, mpsc::Receiver<()>) {
        let shared = Arc::new(Shared::new());
        let (draw_tx, draw_rx) = mpsc::channel(1);
        tokio::spawn(
            FrameScheduler {
                shared: Arc::clone(&shared),
                draw_tx: Some(draw_tx),
                gate,
                deadline: None,
                last_start: None,
                last_end: None,
                held: false,
            }
            .run(),
        );
        (
            Self {
                inner: Arc::new(RequesterInner { shared }),
            },
            draw_rx,
        )
    }

    #[cfg(test)]
    fn send(&self, request: Request) {
        let now = Instant::now();
        {
            let mut pending = self.inner.shared.lock();
            match request {
                Request::Now => {
                    pending.now = Some(pending.now.map_or(now, |prev| prev.min(now)));
                }
                Request::Pointer => {
                    pending.pointer = Some(pending.pointer.map_or(now, |prev| prev.min(now)));
                }
                Request::Stream => {
                    pending.stream = Some(pending.stream.map_or(now, |prev| prev.min(now)));
                }
                Request::At(at) => {
                    pending.at = Some(pending.at.map_or(at, |prev| prev.min(at)));
                }
            }
        }
        self.inner.shared.notify.notify_one();
    }

    /// Draw as soon as the rate cap allows (keys, focus, a paste).
    #[cfg(test)]
    pub fn schedule_frame(&self) {
        self.send(Request::Now);
    }

    /// Draw for pointer input, at most `POINTER_FPS` times a second.
    #[cfg(test)]
    pub fn schedule_pointer(&self) {
        self.send(Request::Pointer);
    }

    /// Draw for streamed content, no sooner than `STREAM_INTERVAL` after the last frame.
    #[cfg(test)]
    pub fn schedule_stream(&self) {
        self.send(Request::Stream);
    }

    /// Draw `delay` from now (an earlier pending request wins).
    #[cfg(test)]
    pub fn schedule_frame_in(&self, delay: Duration) {
        self.send(Request::At(Instant::now() + delay));
    }

    /// The frame asked for was drawn and its bytes queued: the streaming interval counts from now.
    #[cfg(test)]
    pub fn drawn(&self) {
        self.inner.shared.lock().drawn = Some(Instant::now());
        self.inner.shared.notify.notify_one();
    }
}

#[cfg(test)]
impl FrameSchedule for &FrameRequester {
    fn schedule_frame(&mut self) {
        FrameRequester::schedule_frame(self);
    }

    fn schedule_frame_in(&mut self, delay: Duration) {
        FrameRequester::schedule_frame_in(self, delay);
    }
}

/// Drives frame pacing inline inside the single-threaded event loop's `select!` using plain struct fields
/// (no `Mutex` or `Notify` on the hot loop), parameterized by terminal focus (`25 ms` focused / `250 ms` unfocused).
pub struct InlineFrameDriver {
    gate: Gate,
    deadline: Option<Instant>,
    /// Separate resize deadline so trailing burst resizes can postpone up to `RESIZE_MAX_WAIT` without firing
    /// stale intermediate wakeups.
    resize_deadline: Option<Instant>,
    last_start: Option<Instant>,
    last_end: Option<Instant>,
    /// The output gate is closed until the queue falls under `LOW_WATER`.
    held: bool,
    /// Whether the terminal is focused (`STREAM_INTERVAL` when true, `UNFOCUSED_STREAM_INTERVAL` when false).
    focused: bool,
}

impl InlineFrameDriver {
    pub fn new(gate: Gate) -> Self {
        Self {
            gate,
            deadline: None,
            resize_deadline: None,
            last_start: None,
            last_end: None,
            held: false,
            focused: true,
        }
    }

    /// Updates terminal focus state, switching streamed frame cadence between `25 ms` (focused) and `250 ms` (unfocused).
    pub fn set_focused(&mut self, focused: bool) {
        self.focused = focused;
    }

    fn due(&self, request: Request, now: Instant) -> Instant {
        let after =
            |last: Option<Instant>, gap: Duration| last.map_or(now, |last| (last + gap).max(now));
        let capped = after(self.last_start, period(MAX_FPS));
        let last_frame = self.last_end.max(self.last_start);
        match request {
            Request::Now => capped,
            Request::Pointer => after(self.last_start, period(POINTER_FPS)),
            Request::Stream => {
                let interval = if self.focused {
                    STREAM_INTERVAL
                } else {
                    UNFOCUSED_STREAM_INTERVAL
                };
                after(last_frame, interval).max(capped)
            }
            Request::At(at) => at.max(capped),
        }
    }

    fn schedule(&mut self, request: Request, now: Instant) {
        // A held frame already covers the batch. Earlier requests must not pull
        // the output retry forward on every incoming delta or pointer event.
        if self.held && self.deadline.is_some() {
            return;
        }
        let due = self.due(request, now);
        self.deadline = Some(self.deadline.map_or(due, |current| current.min(due)));
    }

    /// Draw as soon as the rate cap allows (keys, focus, a paste).
    pub fn schedule_frame(&mut self) {
        self.schedule(Request::Now, Instant::now());
    }

    /// Draw for pointer input, at most `POINTER_FPS` times a second.
    pub fn schedule_pointer(&mut self) {
        self.schedule(Request::Pointer, Instant::now());
    }

    /// Draw for streamed content, paced by `STREAM_INTERVAL` (focused) or `UNFOCUSED_STREAM_INTERVAL` (unfocused).
    pub fn schedule_stream(&mut self) {
        self.schedule(Request::Stream, Instant::now());
    }

    /// Draw `delay` from now (an earlier pending request wins).
    pub fn schedule_frame_in(&mut self, delay: Duration) {
        let now = Instant::now();
        self.schedule(Request::At(now + delay), now);
    }

    /// Schedules (or postpones) the resize deadline to `delay` from now.
    pub fn schedule_resize_in(&mut self, delay: Duration) {
        let now = Instant::now();
        let due = self.due(Request::At(now + delay), now);
        self.resize_deadline = Some(due);
    }

    /// Clears any pending resize wakeup (e.g. across `$EDITOR`, foreground commands, suspend, `SIGCONT`).
    pub fn clear_resize(&mut self) {
        self.resize_deadline = None;
    }

    /// The frame asked for was drawn and its bytes queued: the streaming interval counts from now.
    pub fn drawn(&mut self) {
        self.last_end = Some(Instant::now());
    }

    /// Returns the next draw deadline, if any.
    pub fn next_deadline(&self) -> Option<std::time::Instant> {
        [self.deadline, self.resize_deadline]
            .into_iter()
            .flatten()
            .min()
            .map(Instant::into_std)
    }

    fn gated(&mut self) -> bool {
        let (pending, cap) = (self.gate)();
        let high = cap.map_or(HIGH_WATER, |n| HIGH_WATER.min(n.saturating_sub(1)));
        let low = LOW_WATER.min(high / 2);
        self.held = if self.held {
            pending > low
        } else {
            pending > high
        };
        self.held
    }

    /// Returns `true` when a frame is due at `now` and the output gate is open.
    pub fn take_due(&mut self, now: std::time::Instant) -> bool {
        let now = Instant::from_std(now);
        let due_main = self.deadline.is_some_and(|at| now >= at);
        let due_resize = self.resize_deadline.is_some_and(|at| now >= at);
        if !due_main && !due_resize {
            return false;
        }
        if self.gated() {
            if due_main {
                self.deadline = Some(now + RETRY);
            }
            if due_resize {
                self.resize_deadline = Some(now + RETRY);
            }
            return false;
        }
        if due_main {
            self.deadline = None;
        }
        if due_resize {
            self.resize_deadline = None;
        }
        self.last_start = Some(now);
        true
    }
}

impl FrameSchedule for &mut InlineFrameDriver {
    fn schedule_frame(&mut self) {
        InlineFrameDriver::schedule_frame(self);
    }

    fn schedule_frame_in(&mut self, delay: Duration) {
        InlineFrameDriver::schedule_frame_in(self, delay);
    }

    fn schedule_resize_in(&mut self, delay: Duration) {
        InlineFrameDriver::schedule_resize_in(self, delay);
    }
}

#[cfg(test)]
struct FrameScheduler {
    shared: Arc<Shared>,
    draw_tx: Option<mpsc::Sender<()>>,
    gate: Gate,
    deadline: Option<Instant>,
    last_start: Option<Instant>,
    last_end: Option<Instant>,
    /// The output gate is closed until the queue falls under `LOW_WATER`.
    held: bool,
}

fn period(fps: u32) -> Duration {
    Duration::from_secs(1) / fps
}

#[cfg(test)]
impl FrameScheduler {
    /// When a request made at `now` may draw.
    fn due(&self, request: Request, now: Instant) -> Instant {
        let after =
            |last: Option<Instant>, gap: Duration| last.map_or(now, |last| (last + gap).max(now));
        let capped = after(self.last_start, period(MAX_FPS));
        let last_frame = self.last_end.max(self.last_start);
        match request {
            Request::Now => capped,
            Request::Pointer => after(self.last_start, period(POINTER_FPS)),
            Request::Stream => after(last_frame, STREAM_INTERVAL).max(capped),
            Request::At(at) => at.max(capped),
        }
    }

    /// Absorbs all coalesced requests from `self.shared`. Returns `false` when all requesters are gone and no
    /// pending work remains.
    fn drain_pending(&mut self) -> bool {
        let batch = {
            let mut pending = self.shared.lock();
            if pending.closed && !pending.has_work() && self.deadline.is_none() {
                return false;
            }
            let closed = pending.closed;
            let state = std::mem::take(&mut *pending);
            pending.closed = closed;
            state
        };
        if let Some(at) = batch.drawn {
            self.last_end = Some(at);
        }
        // A held frame already covers the batch. Earlier requests must not pull
        // the output retry forward on every incoming delta or pointer event.
        if self.held && self.deadline.is_some() {
            return true;
        }
        for (request, now) in [
            batch.now.map(|now| (Request::Now, now)),
            batch.pointer.map(|now| (Request::Pointer, now)),
            batch.stream.map(|now| (Request::Stream, now)),
            batch.at.map(|at| (Request::At(at), at)),
        ]
        .into_iter()
        .flatten()
        {
            let due = self.due(request, now);
            self.deadline = Some(self.deadline.map_or(due, |current| current.min(due)));
        }
        !batch.closed || self.deadline.is_some()
    }

    /// Whether the output queue holds the pending frame back.
    fn gated(&mut self) -> bool {
        // A pointer frame waits like any other: a mouse sweep must not fill the terminal's queue up to the frame cap.
        let (pending, cap) = (self.gate)();
        // Respect small configured caps before producing another frame. An empty
        // queue always accepts one frame, even if that frame alone exceeds the cap.
        let high = cap.map_or(HIGH_WATER, |n| HIGH_WATER.min(n.saturating_sub(1)));
        let low = LOW_WATER.min(high / 2);
        self.held = if self.held {
            pending > low
        } else {
            pending > high
        };
        self.held
    }

    async fn run(mut self) {
        let shared = Arc::clone(&self.shared);
        loop {
            let notified = shared.notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if !self.drain_pending() {
                break;
            }
            let target = self.deadline.unwrap_or_else(Instant::now);
            tokio::select! {
                // Requests first: everything already coalesced merges before a draw fires.
                biased;
                () = &mut notified => {}
                () = sleep_until(target), if self.deadline.is_some() => {
                    let now = Instant::now();
                    if self.gated() {
                        self.deadline = Some(now + RETRY);
                        continue;
                    }
                    self.deadline = None;
                    self.last_start = Some(now);
                    if let Some(draw_tx) = &self.draw_tx {
                        match draw_tx.try_send(()) {
                            Ok(()) | Err(mpsc::error::TrySendError::Full(())) => {}
                            Err(mpsc::error::TrySendError::Closed(())) => break,
                        }
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::time::advance;

    async fn settle() {
        // Let the scheduler task run.
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }
    }

    fn drain(rx: &mut mpsc::Receiver<()>) -> usize {
        let mut count = 0;
        while rx.try_recv().is_ok() {
            count += 1;
        }
        count
    }

    #[tokio::test(start_paused = true)]
    async fn merges_requests_into_one_draw() {
        let (frames, mut draws) = FrameRequester::start();
        frames.schedule_frame();
        frames.schedule_frame();
        frames.schedule_frame();
        settle().await;
        advance(Duration::from_millis(1)).await;
        settle().await;
        assert_eq!(drain(&mut draws), 1);
        advance(Duration::from_secs(1)).await;
        settle().await;
        assert_eq!(drain(&mut draws), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn the_earliest_deadline_wins() {
        let (frames, mut draws) = FrameRequester::start();
        frames.schedule_frame_in(Duration::from_millis(500));
        frames.schedule_frame_in(Duration::from_millis(50));
        settle().await;
        advance(Duration::from_millis(40)).await;
        settle().await;
        assert_eq!(drain(&mut draws), 0);
        advance(Duration::from_millis(20)).await;
        settle().await;
        assert_eq!(drain(&mut draws), 1);
        // The later request merged into the earlier draw.
        advance(Duration::from_secs(1)).await;
        settle().await;
        assert_eq!(drain(&mut draws), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn idle_means_no_wakeups() {
        let (_frames, mut draws) = FrameRequester::start();
        settle().await;
        advance(Duration::from_secs(5)).await;
        settle().await;
        assert_eq!(drain(&mut draws), 0);
    }

    #[tokio::test(start_paused = true)]
    async fn caps_the_frame_rate() {
        let (frames, mut draws) = FrameRequester::start();
        frames.schedule_frame();
        settle().await;
        advance(Duration::from_millis(1)).await;
        settle().await;
        assert_eq!(drain(&mut draws), 1);
        frames.schedule_frame();
        settle().await;
        advance(Duration::from_millis(2)).await;
        settle().await;
        assert_eq!(
            drain(&mut draws),
            0,
            "a second frame inside the 120 fps interval waits"
        );
        advance(Duration::from_millis(10)).await;
        settle().await;
        assert_eq!(drain(&mut draws), 1);
    }

    /// Requests `request` every `every` for `span`, answering each draw with `drawn`; returns the draws.
    async fn drive(
        frames: &FrameRequester,
        draws: &mut mpsc::Receiver<()>,
        request: impl Fn(&FrameRequester),
        every: Duration,
        span: Duration,
    ) -> usize {
        let end = Instant::now() + span;
        let mut count = 0;
        while Instant::now() < end {
            request(frames);
            settle().await;
            advance(every).await;
            settle().await;
            let drawn = drain(draws);
            if drawn > 0 {
                frames.drawn();
            }
            count += drawn;
        }
        count
    }

    #[tokio::test(start_paused = true)]
    async fn a_stream_paints_about_40_frames_a_second_and_keys_paint_at_once() {
        let (frames, mut draws) = FrameRequester::start();
        let streamed = drive(
            &frames,
            &mut draws,
            FrameRequester::schedule_stream,
            Duration::from_millis(2),
            Duration::from_secs(1),
        )
        .await;
        assert!(
            (34..=41).contains(&streamed),
            "a 25 ms floor: {streamed} frames in 1 s"
        );
        // A key right after a streamed frame does not wait for the floor.
        frames.schedule_stream();
        settle().await;
        advance(Duration::from_millis(25)).await;
        settle().await;
        assert_eq!(drain(&mut draws), 1);
        frames.drawn();
        frames.schedule_frame();
        settle().await;
        advance(Duration::from_millis(9)).await;
        settle().await;
        assert_eq!(drain(&mut draws), 1, "a key draws within the 120 fps cap");
        // The last chunk of a burst still paints on its own timer.
        frames.drawn();
        frames.schedule_stream();
        settle().await;
        advance(Duration::from_millis(30)).await;
        settle().await;
        assert_eq!(drain(&mut draws), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn pointer_input_paints_at_60_frames_a_second() {
        let (frames, mut draws) = FrameRequester::start();
        let pointer = drive(
            &frames,
            &mut draws,
            FrameRequester::schedule_pointer,
            Duration::from_millis(1),
            Duration::from_secs(1),
        )
        .await;
        assert!(
            (55..=62).contains(&pointer),
            "{pointer} pointer frames in 1 s"
        );
    }

    #[test]
    fn a_flood_does_not_poll_the_output_gate_between_retries() {
        let checks = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&checks);
        let mut driver = InlineFrameDriver::new(Arc::new(move || {
            let first = counter.fetch_add(1, Ordering::Relaxed) == 0;
            (if first { HIGH_WATER + 1 } else { 0 }, None)
        }));
        driver.schedule_frame();
        let now = std::time::Instant::now() + Duration::from_secs(1);
        assert!(!driver.take_due(now));
        for _ in 0..10_000 {
            driver.schedule_stream();
            driver.schedule_pointer();
            assert!(!driver.take_due(now + RETRY / 2));
        }
        assert_eq!(driver.next_deadline(), Some(now + RETRY));
        assert!(driver.take_due(now + RETRY));
        assert_eq!(checks.load(Ordering::Relaxed), 2);
        assert_eq!(driver.next_deadline(), None);
    }

    #[test]
    fn a_small_output_cap_holds_new_draws_until_there_is_room() {
        let pending = Arc::new(AtomicUsize::new(32));
        let queued = pending.clone();
        let mut driver =
            InlineFrameDriver::new(Arc::new(move || (queued.load(Ordering::Relaxed), Some(32))));
        driver.schedule_frame();
        let now = std::time::Instant::now();
        assert!(!driver.take_due(now));
        pending.store(0, Ordering::Relaxed);
        assert!(driver.take_due(now + RETRY));
    }

    #[tokio::test(start_paused = true)]
    async fn v3_inline_frame_driver_uses_25ms_focused_and_250ms_unfocused() {
        let mut driver = InlineFrameDriver::new(Arc::new(|| (0, None)));
        driver.schedule_frame();
        assert!(driver.take_due(Instant::now().into_std()));
        driver.drawn();

        // Focused: stream frame waits 25ms.
        driver.set_focused(true);
        driver.schedule_stream();
        advance(Duration::from_millis(20)).await;
        assert!(!driver.take_due(Instant::now().into_std()));
        advance(Duration::from_millis(6)).await;
        assert!(driver.take_due(Instant::now().into_std()));
        driver.drawn();

        // Unfocused: stream frame waits 250ms.
        driver.set_focused(false);
        driver.schedule_stream();
        advance(Duration::from_millis(200)).await;
        assert!(!driver.take_due(Instant::now().into_std()));
        advance(Duration::from_millis(55)).await;
        assert!(driver.take_due(Instant::now().into_std()));
    }

    #[tokio::test(start_paused = true)]
    async fn the_output_gate_holds_frames_until_the_queue_drains() {
        let pending = Arc::new(AtomicUsize::new(300 * 1024));
        let gate_pending = Arc::clone(&pending);
        let gate: Gate = Arc::new(move || (gate_pending.load(Ordering::Relaxed), Some(512 * 1024)));
        let (frames, mut draws) = FrameRequester::start_gated(gate);
        frames.schedule_stream();
        settle().await;
        advance(Duration::from_millis(100)).await;
        settle().await;
        assert_eq!(drain(&mut draws), 0, "over the high water");
        pending.store(200 * 1024, Ordering::Relaxed);
        advance(Duration::from_millis(50)).await;
        settle().await;
        assert_eq!(
            drain(&mut draws),
            0,
            "between the waters the gate stays closed"
        );
        pending.store(100 * 1024, Ordering::Relaxed);
        advance(Duration::from_millis(20)).await;
        settle().await;
        assert_eq!(drain(&mut draws), 1);
        frames.drawn();
        // A pointer frame waits over the high water, below the cap too.
        pending.store(300 * 1024, Ordering::Relaxed);
        frames.schedule_pointer();
        settle().await;
        advance(Duration::from_millis(50)).await;
        settle().await;
        assert_eq!(
            drain(&mut draws),
            0,
            "over the high water a pointer frame waits"
        );
        pending.store(0, Ordering::Relaxed);
        advance(Duration::from_millis(20)).await;
        settle().await;
        assert_eq!(drain(&mut draws), 1, "and draws once the queue drains");
    }

    #[tokio::test(start_paused = true)]
    async fn flooding_while_gated_stays_bounded_and_delivers_when_ungated() {
        let pending = Arc::new(AtomicUsize::new(300 * 1024));
        let gate_pending = Arc::clone(&pending);
        let gate: Gate = Arc::new(move || (gate_pending.load(Ordering::Relaxed), Some(512 * 1024)));
        let (frames, mut draws) = FrameRequester::start_gated(gate);
        for _ in 0..100_000 {
            frames.schedule_stream();
        }
        frames.schedule_frame();
        settle().await;
        advance(Duration::from_millis(50)).await;
        settle().await;
        assert_eq!(drain(&mut draws), 0, "still gated under flood");
        pending.store(0, Ordering::Relaxed);
        advance(Duration::from_millis(20)).await;
        settle().await;
        assert_eq!(
            drain(&mut draws),
            1,
            "100k coalesced requests collapse to one draw"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn dropping_requester_while_work_is_pending_draws_once_then_exits_cleanly() {
        let (frames, mut draws) = FrameRequester::start();
        frames.schedule_frame();
        // Drop the only requester while the scheduled frame is still pending.
        drop(frames);
        settle().await;
        assert!(
            draws.recv().await.is_some(),
            "pending frame is still delivered"
        );
        // Scheduler must now exit and close `draws` rather than hanging forever.
        let closed = tokio::time::timeout(Duration::from_millis(50), draws.recv())
            .await
            .expect("scheduler exited after final draw");
        assert!(closed.is_none(), "draw channel closed after scheduler exit");
    }
}
