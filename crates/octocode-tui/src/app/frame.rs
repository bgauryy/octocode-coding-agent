//! `FrameRequester`: a cloneable handle that schedules the next draw, paced as the Node render scheduler paces frames
//! (`packages/tui/src/tui/render-scheduler.ts`, `render-pacing.ts`). Requests merge into the earliest deadline and a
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

use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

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

#[derive(Debug, Default)]
struct Pending {
    now: Option<Instant>,
    pointer: Option<Instant>,
    stream: Option<Instant>,
    at: Option<Instant>,
    /// Tracks whether the latest `Now` vs `Pointer` request sets `pointer` to `false` or `true`.
    pointer_override: Option<bool>,
    drawn: Option<Instant>,
    closed: bool,
}

impl Pending {
    fn has_work(&self) -> bool {
        self.now.is_some()
            || self.pointer.is_some()
            || self.stream.is_some()
            || self.at.is_some()
            || self.drawn.is_some()
    }
}

#[derive(Debug)]
struct Shared {
    pending: Mutex<Pending>,
    notify: Notify,
}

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

#[derive(Debug)]
struct RequesterInner {
    shared: Arc<Shared>,
}

impl Drop for RequesterInner {
    fn drop(&mut self) {
        self.shared.lock().closed = true;
        self.shared.notify.notify_one();
    }
}

/// Schedules draws in O(1) memory regardless of request burst rate.
#[derive(Debug, Clone)]
pub struct FrameRequester {
    inner: Arc<RequesterInner>,
}

impl FrameRequester {
    /// A requester without an output gate, and the bounded receiver that gets one `()` per due frame.
    #[cfg(test)]
    pub fn start() -> (Self, mpsc::Receiver<()>) {
        Self::start_gated(Arc::new(|| (0, None)))
    }

    /// An inline requester driven directly by the event loop's `select!` (no extra Tokio task or mpsc ping-pong).
    pub fn start_inline(gate: Gate) -> (Self, InlineFrameDriver) {
        let shared = Arc::new(Shared::new());
        let driver = InlineFrameDriver {
            scheduler: FrameScheduler {
                shared: Arc::clone(&shared),
                draw_tx: None,
                gate,
                deadline: None,
                pointer: false,
                last_start: None,
                last_end: None,
                held: false,
            },
        };
        (
            Self {
                inner: Arc::new(RequesterInner { shared }),
            },
            driver,
        )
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
                pointer: false,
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

    fn send(&self, request: Request) {
        let now = Instant::now();
        {
            let mut pending = self.inner.shared.lock();
            match request {
                Request::Now => {
                    pending.now = Some(pending.now.map_or(now, |prev| prev.min(now)));
                    pending.pointer_override = Some(false);
                }
                Request::Pointer => {
                    pending.pointer = Some(pending.pointer.map_or(now, |prev| prev.min(now)));
                    pending.pointer_override = Some(true);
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
    pub fn schedule_frame(&self) {
        self.send(Request::Now);
    }

    /// Draw for pointer input, at most `POINTER_FPS` times a second.
    pub fn schedule_pointer(&self) {
        self.send(Request::Pointer);
    }

    /// Draw for streamed content, no sooner than `STREAM_INTERVAL` after the last frame.
    pub fn schedule_stream(&self) {
        self.send(Request::Stream);
    }

    /// Draw `delay` from now (an earlier pending request wins).
    pub fn schedule_frame_in(&self, delay: Duration) {
        self.send(Request::At(Instant::now() + delay));
    }

    /// The frame asked for was drawn and its bytes queued: the streaming interval counts from now.
    pub fn drawn(&self) {
        self.inner.shared.lock().drawn = Some(Instant::now());
        self.inner.shared.notify.notify_one();
    }
}

/// Drives frame pacing inline inside the event loop's own `select!` without spawning a second Tokio task.
pub struct InlineFrameDriver {
    scheduler: FrameScheduler,
}

impl InlineFrameDriver {
    /// Absorbs pending requests and returns the next draw deadline, if any.
    pub fn next_deadline(&mut self) -> Option<std::time::Instant> {
        self.scheduler.drain_pending();
        self.scheduler.deadline.map(Instant::into_std)
    }

    /// Absorbs pending requests and returns `true` when a frame is due at `now` and the output gate is open.
    pub fn take_due(&mut self, now: std::time::Instant) -> bool {
        self.scheduler.drain_pending();
        let now = Instant::from_std(now);
        let Some(deadline) = self.scheduler.deadline else {
            return false;
        };
        if now < deadline {
            return false;
        }
        if self.scheduler.gated() {
            self.scheduler.deadline = Some(now + RETRY);
            return false;
        }
        self.scheduler.deadline = None;
        self.scheduler.pointer = false;
        self.scheduler.last_start = Some(now);
        true
    }
}

struct FrameScheduler {
    shared: Arc<Shared>,
    #[cfg_attr(not(test), allow(dead_code))]
    draw_tx: Option<mpsc::Sender<()>>,
    gate: Gate,
    deadline: Option<Instant>,
    /// The pending frame follows the pointer: it waits only at the frame cap.
    pointer: bool,
    last_start: Option<Instant>,
    last_end: Option<Instant>,
    /// The output gate is closed until the queue falls under `LOW_WATER`.
    held: bool,
}

fn period(fps: u32) -> Duration {
    Duration::from_secs(1) / fps
}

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
        if let Some(pointer) = batch.pointer_override {
            self.pointer = pointer;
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

    #[cfg(test)]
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
                    self.pointer = false;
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
        let (frames, mut driver) = FrameRequester::start_inline(Arc::new(move || {
            let first = counter.fetch_add(1, Ordering::Relaxed) == 0;
            (if first { HIGH_WATER + 1 } else { 0 }, None)
        }));
        frames.schedule_frame();
        let now = std::time::Instant::now() + Duration::from_secs(1);
        assert!(!driver.take_due(now));
        for _ in 0..10_000 {
            frames.schedule_stream();
            frames.schedule_pointer();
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
        let (frames, mut driver) = FrameRequester::start_inline(Arc::new(move || {
            (queued.load(Ordering::Relaxed), Some(32))
        }));
        frames.schedule_frame();
        let now = std::time::Instant::now();
        assert!(!driver.take_due(now));
        pending.store(0, Ordering::Relaxed);
        assert!(driver.take_due(now + RETRY));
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
