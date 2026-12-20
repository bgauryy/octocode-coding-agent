use super::*;

/// Lines per isolated wheel notch.
const NOTCH_LINES: f64 = 3.0;
const NOTCH_GAP_MS: f64 = 100.0;
const SAME_READ_MS: f64 = 1.0;
const FRAME_MS: f64 = 1000.0 / 60.0;
const MAX_FRAME_LINES: i64 = 24;
const MAX_PENDING_LINES: i64 = MAX_FRAME_LINES * 20;
/// Events closer than this are one physical notch: one line each.
pub const BURST_GAP_MS: f64 = 5.0;
const GESTURE_GAP_MS: f64 = 200.0;
const REFERENCE_GAP_MS: f64 = 100.0;
const MAX_AUTO_LINES: f64 = 12.0;
const FLICK_GAP_MS: f64 = 17.0;
const FLICK_RAMP_EVENTS: u32 = 3;
const FLICK_BASE_LINES: f64 = 1.5;
const FLICK_SUSTAIN_EVENTS: f64 = 60.0;
const MAX_FLICK_LINES: f64 = 8.0;

/// `fullscreenWheelScrollLines`: a fixed count or `auto`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WheelLines {
    Auto,
    Fixed(u32),
}

impl WheelLines {
    /// From the host setting (`"auto"` or a number).
    pub fn from_setting(value: &serde_json::Value) -> Self {
        match value.as_f64() {
            Some(lines) if lines.is_finite() => Self::Fixed(lines.max(1.0).floor() as u32),
            _ => Self::Auto,
        }
    }
}

/// Wheel events to line counts: an isolated event moves three lines; faster
/// notches move more on terminals that do not accelerate; terminals that accelerate themselves get a flick
/// detector. The lines of one 60 Hz frame move at most 24 together, the rest waits for the next frame.
#[derive(Debug, Clone)]
pub struct WheelAccelerator {
    lines: WheelLines,
    /// `true` for per-notch terminals (the model name `accelerate` is the TypeScript flag's).
    accelerate: bool,
    last_time: f64,
    last_direction: i8,
    average_gap: Option<f64>,
    carry: f64,
    flick_run: u32,
    flick_gap: Option<f64>,
    read_gap: f64,
    read_events: u32,
    frame_start: f64,
    frame_lines: i64,
    pending: i64,
    pending_direction: i8,
}

impl WheelAccelerator {
    /// `per_line`: local macOS terminals (one OS-accelerated event per line); everything else is per notch.
    pub fn new(lines: WheelLines, per_line: bool) -> Self {
        Self {
            lines,
            accelerate: !per_line,
            last_time: f64::NEG_INFINITY,
            last_direction: 0,
            average_gap: None,
            carry: 0.0,
            flick_run: 0,
            flick_gap: None,
            read_gap: f64::INFINITY,
            read_events: 0,
            frame_start: f64::NEG_INFINITY,
            frame_lines: 0,
            pending: 0,
            pending_direction: 1,
        }
    }

    /// Lines for a wheel event in `direction` (-1 up, 1 down) at `now` ms: 0 once the frame's cap is reached.
    #[cfg(test)]
    pub fn next(&mut self, direction: i8, now: f64) -> i64 {
        self.next_scaled(direction, now, 1)
    }

    /// Like [`Self::next`], applying `multiplier` (e.g. `ALT_WHEEL_MULTIPLIER`) *before* `limit_frame` capping so
    /// held-back lines preserve the multiplier and `WheelLines::Fixed` also respects `MAX_FRAME_LINES`.
    pub fn next_scaled(&mut self, direction: i8, now: f64, multiplier: i64) -> i64 {
        let scale = multiplier.max(1);
        let raw_lines = match self.lines {
            WheelLines::Fixed(lines) => i64::from(lines.max(1)),
            WheelLines::Auto => {
                let gap = now - self.last_time;
                let same_read = direction == self.last_direction && gap < SAME_READ_MS;
                let pace;
                if same_read {
                    self.read_events += 1;
                    pace = self.read_gap.min(NOTCH_GAP_MS) / f64::from(self.read_events);
                } else {
                    pace = gap / f64::from(self.read_events.max(1));
                    self.read_gap = gap;
                    self.read_events = 1;
                }
                if self.accelerate {
                    self.notch(direction, now, gap)
                } else {
                    self.flick(direction, now, gap, pace)
                }
            }
        };
        let lines = raw_lines.saturating_mul(scale);
        if direction != self.pending_direction {
            self.pending = 0;
        }
        self.pending_direction = direction;
        self.limit_frame(lines.saturating_add(self.pending), now)
    }

    /// Moves the lines the frame cap held back, as far as the frame at `now` allows.
    pub fn take_pending(&mut self, now: f64) -> (i8, i64) {
        let direction = self.pending_direction;
        (direction, self.limit_frame(self.pending, now))
    }

    /// Whether lines wait for a following frame.
    pub fn has_pending(&self) -> bool {
        self.pending > 0
    }

    /// Drops held-back lines (focus loss).
    pub fn clear_pending(&mut self) {
        self.pending = 0;
    }

    fn notch(&mut self, direction: i8, now: f64, gap: f64) -> i64 {
        let same_gesture = direction == self.last_direction && gap <= GESTURE_GAP_MS;
        self.last_time = now;
        self.last_direction = direction;
        if !same_gesture {
            self.average_gap = None;
            self.carry = 0.0;
            return NOTCH_LINES as i64;
        }
        if gap < BURST_GAP_MS {
            return 1;
        }
        let average = self
            .average_gap
            .map_or(gap, |previous| (previous + gap) / 2.0);
        self.average_gap = Some(average);
        let scale = (REFERENCE_GAP_MS / average).max(1.0);
        self.whole((NOTCH_LINES * scale).min(MAX_AUTO_LINES))
    }

    fn flick(&mut self, direction: i8, now: f64, gap: f64, pace: f64) -> i64 {
        let same_direction = direction == self.last_direction;
        let dense = same_direction && pace <= FLICK_GAP_MS;
        self.last_time = now;
        self.last_direction = direction;
        if !dense {
            self.flick_run = 0;
            self.flick_gap = None;
            if !same_direction || gap >= NOTCH_GAP_MS {
                self.carry = 0.0;
            }
            let lines = (NOTCH_LINES * gap.min(NOTCH_GAP_MS)) / NOTCH_GAP_MS;
            if lines > 1.0 {
                return self.whole(lines);
            }
            self.carry = 0.0;
            return 1;
        }
        self.flick_run += 1;
        if self.flick_run == 1 {
            self.carry = 0.0;
        }
        let clamped = pace.max(1.0);
        let flick_gap = self
            .flick_gap
            .map_or(clamped, |previous| previous * 0.75 + clamped * 0.25);
        self.flick_gap = Some(flick_gap);
        if self.flick_run < FLICK_RAMP_EVENTS {
            return 1;
        }
        let velocity = FLICK_GAP_MS / flick_gap;
        let sustain =
            1.0 + ((f64::from(self.flick_run - FLICK_RAMP_EVENTS)) / FLICK_SUSTAIN_EVENTS).min(1.0);
        self.whole((FLICK_BASE_LINES * velocity * sustain).clamp(1.0, MAX_FLICK_LINES))
    }

    fn whole(&mut self, lines: f64) -> i64 {
        let total = lines + self.carry;
        let whole = total.floor();
        self.carry = total - whole;
        whole as i64
    }

    fn limit_frame(&mut self, lines: i64, now: f64) -> i64 {
        if now - self.frame_start >= FRAME_MS {
            self.frame_start = now;
            self.frame_lines = 0;
        }
        let allowed = lines.min(MAX_FRAME_LINES - self.frame_lines).max(0);
        self.frame_lines += allowed;
        self.pending = (lines - allowed).clamp(0, MAX_PENDING_LINES);
        allowed
    }
}

/// How often a frame of held-back wheel lines is due.
pub const WHEEL_FRAME: Duration = Duration::from_millis(17);

// ---------------------------------------------------------------------------------------------------------------
// Selection drag auto-scroll
// ---------------------------------------------------------------------------------------------------------------

#[cfg(test)]
mod tests;
