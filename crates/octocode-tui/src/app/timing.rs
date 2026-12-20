//! Input timing the event loop keeps between events: the resize debounce and the wheel-as-arrows burst detector.

use std::time::{Duration, Instant};

/// A lone resize redraws after this long.
pub const RESIZE_LONE: Duration = Duration::from_millis(12);
/// Later resizes of a burst restart this wait.
pub const RESIZE_BURST: Duration = Duration::from_millis(80);
/// A burst never waits longer than this from its first resize.
pub const RESIZE_MAX_WAIT: Duration = Duration::from_millis(250);
/// Arrow keys closer than this are one wheel burst.
pub const ARROW_BURST_GAP: Duration = Duration::from_millis(5);

/// The timers `handle_event` carries from one event to the next.
#[derive(Debug, Clone, Copy, Default)]
pub struct InputTiming {
    /// Redraw timing after resizes.
    pub resize: ResizeDebounce,
    /// Wheel-as-arrows detection.
    pub arrows: ArrowBurst,
}

/// `at + delay`, or `at` in the (unreachable) case the clock would overflow.
fn after(at: Instant, delay: Duration) -> Instant {
    at.checked_add(delay).unwrap_or(at)
}

/// When to redraw after a resize. The first resize after a quiet spell draws after 12 ms,
/// and later resizes before that frame keep its deadline. After a frame, resizes that keep coming wait 80 ms from the
/// latest, but never more than 250 ms from that frame. The loop's frame requester keeps the earliest deadline it holds
/// and cannot postpone one, so inside a burst the frame comes 80 ms after the burst's first resize past a frame, not
/// after its last: a window drag repaints about every 80 ms, where Node waits for a pause (at most 250 ms).
#[derive(Debug, Clone, Copy, Default)]
pub struct ResizeDebounce {
    last_event: Option<Instant>,
    /// When the burst started, or when its latest frame drew: the 250 ms cap counts from here.
    window_start: Option<Instant>,
    /// The burst's first frame has not drawn yet; it keeps its 12 ms deadline.
    leading: bool,
    /// The frame this debounce asked for that has not drawn yet.
    pending: Option<Instant>,
    /// True while a scheduled resize frame is held (e.g. by the output gate) and has not yet drawn.
    frame_held: bool,
}

impl ResizeDebounce {
    /// Marks whether the scheduled resize frame is currently held undrawn by the loop.
    pub fn set_held(&mut self, held: bool) {
        self.frame_held = held;
    }

    /// Records that the debounced resize frame actually drew at `now`, advancing the burst cap window from `now`.
    pub fn note_drawn(&mut self, now: Instant) {
        self.pending = None;
        self.window_start = Some(now);
        self.leading = false;
        self.frame_held = false;
    }

    /// Clears all pending resize timing state (e.g. across `$EDITOR`, foreground commands, suspend, `SIGCONT`).
    pub fn reset(&mut self) {
        *self = Self::default();
    }

    /// The delay before the frame that shows a resize seen at `now`.
    pub fn delay(&mut self, now: Instant) -> Duration {
        if !self.frame_held
            && let Some(at) = self.pending
            && at <= now
        {
            // Fallback for isolated callers that do not invoke `note_drawn` explicitly.
            self.pending = None;
            self.window_start = Some(at);
            self.leading = false;
        }
        let in_burst = self
            .last_event
            .is_some_and(|last| now.saturating_duration_since(last) < RESIZE_BURST);
        self.last_event = Some(now);
        if !in_burst {
            self.window_start = Some(now);
            self.leading = true;
        }
        let start = self.window_start.unwrap_or(now);
        let due = if self.leading {
            let deadline = after(start, RESIZE_LONE).max(now);
            self.pending
                .map_or(deadline, |pending| pending.min(deadline))
        } else {
            // Postpone trailing burst resizes up to `window_start + RESIZE_MAX_WAIT` (250 ms).
            after(now, RESIZE_BURST)
                .min(after(start, RESIZE_MAX_WAIT))
                .max(now)
        };
        self.pending = Some(due);
        due.saturating_duration_since(now)
    }
}

/// Detects the wheel arriving as Up/Down arrows (alternate-scroll mode while the mouse is released): an arrow less
/// than `ARROW_BURST_GAP` after the previous one, in either direction, belongs to a burst.
#[derive(Debug, Clone, Copy, Default)]
pub struct ArrowBurst {
    last: Option<Instant>,
}

impl ArrowBurst {
    /// Records an arrow; true when it continues a burst.
    pub fn observe(&mut self, now: Instant) -> bool {
        let continues = self
            .last
            .is_some_and(|at| now.saturating_duration_since(at) < ARROW_BURST_GAP);
        self.last = Some(now);
        continues
    }

    /// Forgets the last arrow (focus lost, the mouse handed over).
    pub fn reset(&mut self) {
        self.last = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Feeds resizes at `times` (ms) through the debounce and a frame requester that, like `app/frame.rs`, keeps
    /// the earliest deadline it holds and draws at it; returns the draw times (ms).
    fn resize_draws(times: &[u64]) -> Vec<u64> {
        let t0 = Instant::now();
        let ms = |at: Instant| u64::try_from(at.duration_since(t0).as_millis()).unwrap_or(0);
        let mut debounce = ResizeDebounce::default();
        let mut scheduled: Option<Instant> = None;
        let mut draws = Vec::new();
        for &time in times {
            let now = t0 + Duration::from_millis(time);
            if let Some(at) = scheduled.filter(|at| *at <= now) {
                draws.push(ms(at));
                debounce.note_drawn(at);
            }
            let at = now + debounce.delay(now);
            scheduled = Some(at);
        }
        draws.extend(scheduled.map(ms));
        draws
    }

    #[test]
    fn a_lone_resize_and_a_short_burst_draw_after_12ms() {
        assert_eq!(resize_draws(&[0]), vec![12]);
        // Later resizes before the first frame keep its deadline; that frame shows the latest size.
        assert_eq!(resize_draws(&[0, 4, 9]), vec![12]);
        // After a quiet spell the next resize is lone again.
        assert_eq!(resize_draws(&[0, 300]), vec![12, 312]);
    }

    #[test]
    fn a_long_window_drag_never_draws_on_every_resize() {
        // A drag that sends a resize every 16 ms for a second.
        let times: Vec<u64> = (0..=62).map(|step| step * 16).collect();
        let draws = resize_draws(&times);
        assert_eq!(draws.first(), Some(&12));
        let burst = u64::try_from(RESIZE_BURST.as_millis()).unwrap_or(0);
        let cap = u64::try_from(RESIZE_MAX_WAIT.as_millis()).unwrap_or(0);
        for pair in draws.windows(2) {
            let gap = pair[1] - pair[0];
            assert!((burst..=cap).contains(&gap), "frames {pair:?} in {draws:?}");
        }
        // The last resize is drawn at most 80 ms after it.
        let last = draws.last().copied().unwrap_or(0);
        assert!((992..=992 + burst).contains(&last), "{draws:?}");
        assert!(draws.len() <= 14, "{draws:?}");
    }

    #[test]
    fn arrows_in_a_burst_are_wheel_ticks() {
        let mut burst = ArrowBurst::default();
        let t0 = Instant::now();
        assert!(!burst.observe(t0));
        assert!(burst.observe(t0 + Duration::from_millis(3)));
        // Either direction continues it.
        assert!(burst.observe(t0 + Duration::from_millis(6)));
        // Exactly 5 ms later is a key press again, as is anything after a pause.
        assert!(!burst.observe(t0 + Duration::from_millis(11)));
        assert!(!burst.observe(t0 + Duration::from_millis(60)));
        burst.reset();
        assert!(!burst.observe(t0 + Duration::from_millis(61)));
    }

    #[test]
    fn v3_burst_resizes_postpone_and_cap_at_250ms() {
        // 60 SIGWINCH events spaced 16 ms apart (~960 ms continuous drag).
        let times: Vec<u64> = (0..60).map(|i| i * 16).collect();
        let draws = resize_draws(&times);
        assert!(
            draws.len() <= 14,
            "continuous 60-event drag must produce <= 14 draws/sec, got {}: {draws:?}",
            draws.len()
        );
        // After the leading 12 ms draw, consecutive draws during the continuous drag are spaced by ~250 ms.
        for pair in draws.windows(2).skip(1) {
            let gap = pair[1].saturating_sub(pair[0]);
            assert!(
                gap <= 250,
                "burst draw gap must not exceed RESIZE_MAX_WAIT (250 ms), got {gap} ms in {draws:?}"
            );
        }
        let last_event = *times.last().unwrap();
        let last_draw = *draws.last().unwrap();
        assert!(
            last_draw >= last_event && last_draw <= last_event + 250,
            "final draw ({last_draw} ms) must settle within 250 ms of last resize ({last_event} ms)"
        );
    }
}
