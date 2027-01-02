//! The check-off flash: a step that turns `Done` glows with the success colour for [`SETTLE_MS`] before it settles to
//! the muted done style. The tracker remembers each row's last seen state per thread (the draw thread), so a row seen
//! for the first time never flashes. Nothing flashes unless decoration moves ([`decor_moves`]).

use std::cell::RefCell;
use std::collections::HashMap;
use std::time::Duration;

use super::decor_moves;
use crate::protocol::{ChecklistItem, UiState};
use crate::ui::component::Ctx;

/// How long a freshly done row stays highlighted.
pub(super) const SETTLE_MS: f64 = 600.0;
/// The part of the window that is bright; the rest is the success colour at rest.
const BRIGHT_MS: f64 = 300.0;

/// How far a check-off has settled.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Flash {
    /// Bold success colour.
    Bright,
    /// Success colour, no bold.
    Settling,
}

#[derive(Default)]
struct Tracker {
    seen: HashMap<String, UiState>,
    /// Row id to the wall time (ms) it turned `Done`.
    done_at: HashMap<String, f64>,
}

thread_local! {
    static TRACKER: RefCell<Tracker> = RefCell::new(Tracker::default());
}

/// Records the rows' states: a row that was seen not done and is now done starts its flash at `ctx.wall_ms`. Rows
/// that left the list are forgotten. Safe to call any number of times per frame.
pub(super) fn observe(ctx: &Ctx<'_>, items: &[ChecklistItem]) {
    TRACKER.with(|tracker| {
        let mut tracker = tracker.borrow_mut();
        for item in items {
            let was = tracker.seen.insert(item.id.clone(), item.state.clone());
            if item.state == UiState::Done && was.is_some_and(|was| was != UiState::Done) {
                tracker.done_at.insert(item.id.clone(), ctx.wall_ms);
            } else if item.state != UiState::Done {
                tracker.done_at.remove(&item.id);
            }
        }
        let Tracker { seen, done_at } = &mut *tracker;
        seen.retain(|id, _| items.iter().any(|item| &item.id == id));
        done_at.retain(|id, at| {
            items.iter().any(|item| &item.id == id) && ctx.wall_ms - *at < SETTLE_MS
        });
    });
}

/// The flash of row `id` now, if it is inside its window and decoration moves.
pub(super) fn of(ctx: &Ctx<'_>, id: &str) -> Option<Flash> {
    if !decor_moves(ctx) {
        return None;
    }
    let at = TRACKER.with(|tracker| tracker.borrow().done_at.get(id).copied())?;
    let age = ctx.wall_ms - at;
    if !(0.0..SETTLE_MS).contains(&age) {
        None
    } else if age < BRIGHT_MS {
        Some(Flash::Bright)
    } else {
        Some(Flash::Settling)
    }
}

/// The next redraw a settling flash needs: the exact boundary where `Bright` drops to `Settling` or `Settling`
/// finishes; `None` when nothing flashes.
pub(super) fn next_frame_in(ctx: &Ctx<'_>) -> Option<Duration> {
    if !decor_moves(ctx) {
        return None;
    }
    TRACKER.with(|tracker| {
        tracker
            .borrow()
            .done_at
            .values()
            .filter_map(|at| {
                let age = ctx.wall_ms - *at;
                if !(0.0..SETTLE_MS).contains(&age) {
                    None
                } else if age < BRIGHT_MS {
                    Some(Duration::from_secs_f64((BRIGHT_MS - age) / 1000.0))
                } else {
                    Some(Duration::from_secs_f64((SETTLE_MS - age) / 1000.0))
                }
            })
            .min()
    })
}
