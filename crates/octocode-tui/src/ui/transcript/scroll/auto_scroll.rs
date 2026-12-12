use super::*;

/// Ticks of a drag held on or past the viewport's edge.
pub const AUTO_SCROLL_INTERVAL: Duration = Duration::from_millis(40);
const SPEED_UNIT_MS: u64 = 50;
const AUTO_SCROLL_RAMP_MS: u64 = 500;
const AUTO_SCROLL_MAX_LINES: u64 = 24;

/// Scrolls a selection drag held past the transcript edge: lines per tick grow with the distance past the edge and
/// with how long the drag is held (`selection-auto-scroll.ts`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AutoScroll {
    pub pointer: Option<Position>,
    direction: i8,
    distance: u64,
    held_ms: u64,
    carry: u64,
    last: Option<Instant>,
}

impl AutoScroll {
    /// Follows a drag motion: starts, retargets or stops by where the pointer is relative to the visible rows.
    pub fn update(&mut self, pointer: Position, visible_top: u16, visible_bottom: u16) {
        let direction = if pointer.y <= visible_top {
            -1
        } else if pointer.y >= visible_bottom {
            1
        } else {
            0
        };
        if direction == 0 {
            self.stop();
            return;
        }
        if direction != self.direction {
            self.held_ms = 0;
            self.carry = SPEED_UNIT_MS;
        }
        self.pointer = Some(pointer);
        self.direction = direction;
        self.distance = if direction < 0 {
            u64::from(visible_top - pointer.y) + 1
        } else {
            u64::from(pointer.y - visible_bottom) + 1
        };
    }

    pub fn is_active(&self) -> bool {
        self.direction != 0
    }

    /// -1 while scrolling up, 1 down, 0 when stopped.
    pub fn direction(&self) -> i8 {
        self.direction
    }

    pub fn stop(&mut self) {
        *self = Self::default();
    }

    fn step(&self) -> u64 {
        AUTO_SCROLL_MAX_LINES.min(self.distance + self.held_ms / AUTO_SCROLL_RAMP_MS)
    }

    /// Lines earned since the last call (signed), whole ticks only.
    pub fn tick(&mut self, now: Instant) -> i64 {
        if !self.is_active() {
            return 0;
        }
        let Some(last) = self.last else {
            self.last = Some(now);
            self.carry = self.carry.max(SPEED_UNIT_MS);
            return self.take_whole();
        };
        let mut lines = 0;
        let mut at = last;
        let mut ticks = 0;
        while now.saturating_duration_since(at) >= AUTO_SCROLL_INTERVAL && ticks < 6 {
            at += AUTO_SCROLL_INTERVAL;
            ticks += 1;
            self.carry += self.step() * 40;
            self.held_ms += 40;
            lines += self.take_whole();
        }
        if ticks > 0 {
            // A stall does not queue a backlog of ticks.
            self.last = Some(if ticks == 6 { now } else { at });
        }
        lines
    }

    fn take_whole(&mut self) -> i64 {
        let whole = self.carry / SPEED_UNIT_MS;
        self.carry -= whole * SPEED_UNIT_MS;
        i64::from(self.direction) * i64::try_from(whole).unwrap_or(0)
    }
}
