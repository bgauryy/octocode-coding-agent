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
//! `RETRY`) until the queue falls under `LOW_WATER`; a pointer frame waits only once the queue reached the frame cap.

use std::sync::Arc;
use std::time::Duration;

use tokio::sync::mpsc;
use tokio::time::{Instant, sleep_until};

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

#[derive(Debug, Clone, Copy)]
enum Message {
    Request(Request, Instant),
    /// The frame's write was queued at this time.
    Drawn(Instant),
}

/// Schedules draws.
#[derive(Debug, Clone)]
pub struct FrameRequester {
    tx: mpsc::UnboundedSender<Message>,
}

impl FrameRequester {
    /// A requester without an output gate, and the receiver that gets one `()` per due frame.
    #[cfg(test)]
    pub fn start() -> (Self, mpsc::UnboundedReceiver<()>) {
        Self::start_gated(Arc::new(|| (0, None)))
    }

    /// A requester whose frames wait at the output gate `gate`.
    pub fn start_gated(gate: Gate) -> (Self, mpsc::UnboundedReceiver<()>) {
        let (tx, rx) = mpsc::unbounded_channel();
        let (draw_tx, draw_rx) = mpsc::unbounded_channel();
        tokio::spawn(
            FrameScheduler {
                rx,
                draw_tx,
                gate,
                deadline: None,
                pointer: false,
                last_start: None,
                last_end: None,
                held: false,
            }
            .run(),
        );
        (Self { tx }, draw_rx)
    }

    fn send(&self, request: Request) {
        let _ = self.tx.send(Message::Request(request, Instant::now()));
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
        let _ = self.tx.send(Message::Drawn(Instant::now()));
    }
}

struct FrameScheduler {
    rx: mpsc::UnboundedReceiver<Message>,
    draw_tx: mpsc::UnboundedSender<()>,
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
        match request {
            Request::Now => capped,
            Request::Pointer => after(self.last_start, period(POINTER_FPS)),
            Request::Stream => after(self.last_end, STREAM_INTERVAL).max(capped),
            Request::At(at) => at.max(capped),
        }
    }

    fn take(&mut self, message: Message) {
        match message {
            Message::Request(request, now) => {
                let due = self.due(request, now);
                // The frame serves every pending request; pointer input makes it a pointer frame, a key a key frame.
                match request {
                    Request::Pointer => self.pointer = true,
                    Request::Now => self.pointer = false,
                    Request::Stream | Request::At(_) => {}
                }
                self.deadline = Some(self.deadline.map_or(due, |current| current.min(due)));
            }
            Message::Drawn(at) => self.last_end = Some(at),
        }
    }

    /// Whether the output queue holds the pending frame back.
    fn gated(&mut self) -> bool {
        let (pending, cap) = (self.gate)();
        self.held = if self.held {
            pending > LOW_WATER
        } else {
            pending > HIGH_WATER
        };
        if self.pointer {
            return match cap {
                Some(cap) => pending >= cap,
                None => self.held,
            };
        }
        self.held
    }

    async fn run(mut self) {
        loop {
            let target = self.deadline.unwrap_or_else(Instant::now);
            tokio::select! {
                // Requests first: everything already queued merges before a draw fires.
                biased;
                message = self.rx.recv() => {
                    let Some(message) = message else { break };
                    self.take(message);
                }
                () = sleep_until(target), if self.deadline.is_some() => {
                    let now = Instant::now();
                    if self.gated() {
                        self.deadline = Some(now + RETRY);
                        continue;
                    }
                    self.deadline = None;
                    self.pointer = false;
                    self.last_start = Some(now);
                    if self.draw_tx.send(()).is_err() {
                        break;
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

    fn drain(rx: &mut mpsc::UnboundedReceiver<()>) -> usize {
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
        draws: &mut mpsc::UnboundedReceiver<()>,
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
        // A lone pointer frame goes past the high water, not past the cap.
        pending.store(300 * 1024, Ordering::Relaxed);
        frames.schedule_pointer();
        settle().await;
        advance(Duration::from_millis(20)).await;
        settle().await;
        assert_eq!(drain(&mut draws), 1);
        pending.store(600 * 1024, Ordering::Relaxed);
        frames.schedule_pointer();
        settle().await;
        advance(Duration::from_millis(50)).await;
        settle().await;
        assert_eq!(drain(&mut draws), 0, "at the cap the pointer frame waits");
    }
}
