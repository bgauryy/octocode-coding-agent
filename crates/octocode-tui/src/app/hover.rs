//! Whether the terminal should report bare pointer motion (?1003): decided from the view after each batch and
//! passed to the terminal guard.

use ratatui::layout::{Position, Rect};

use crate::ui::ViewState;
use crate::ui::interact::{HoverPolicy, HoverStyle, Target};

/// Columns left of a scrollbar where the pointer counts as approaching it (`NEAR_COLUMNS`).
const SCROLLBAR_NEAR_COLUMNS: u16 = 3;

/// Whether bare pointer motion is worth tracking now (`wantsHover` or an active search): transcript search is open;
/// with row hover on (`HoverPolicy::All`, the default outside a multiplexer), any region this frame paints on hover;
/// else, with no modal up, the pointer was last seen on a scrollbar or up to three columns left of it. A visible
/// scrollbar alone does not ask for it; click, wheel and drag reports still place the pointer. Never under a screen
/// reader.
pub fn hover_wanted(view: &ViewState, screen_reader: bool) -> bool {
    if screen_reader || view.pointer.options.hover == HoverPolicy::Off {
        return false;
    }
    if view.transcript.search.open {
        return true;
    }
    let regions = view.interact.regions();
    if view.pointer.options.hover == HoverPolicy::All
        && regions
            .iter()
            .any(|region| region.hover != HoverStyle::None)
    {
        return true;
    }
    if regions
        .iter()
        .any(|region| matches!(region.target, Target::Blocker { .. }))
    {
        return false;
    }
    let Some(pointer) = view.pointer.position else {
        return false;
    };
    regions.iter().any(|region| {
        matches!(region.target, Target::Scrollbar { .. }) && near_scrollbar(region.rect, pointer)
    })
}

/// Whether `pointer` is on `bar` or within `SCROLLBAR_NEAR_COLUMNS` to its left, on one of its rows.
fn near_scrollbar(bar: Rect, pointer: Position) -> bool {
    !bar.is_empty()
        && pointer.y >= bar.y
        && pointer.y < bar.bottom()
        && pointer.x < bar.right()
        && pointer.x >= bar.x.saturating_sub(SCROLLBAR_NEAR_COLUMNS)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ui::interact::{Region, ScrollOwner};

    fn view_with_scrollbar(bar: Rect) -> ViewState {
        let mut view = ViewState::new();
        view.interact.add(Region::new(
            bar,
            Target::Scrollbar {
                owner: ScrollOwner::Transcript,
            },
        ));
        view
    }

    #[test]
    fn hover_is_wanted_only_beside_a_scrollbar_or_while_searching() {
        let bar = Rect::new(79, 2, 1, 10);
        let mut view = view_with_scrollbar(bar);
        assert!(!hover_wanted(&view, false), "no pointer seen yet");
        view.pointer.position = Some(Position::new(10, 5));
        assert!(!hover_wanted(&view, false), "a visible scrollbar alone");
        for x in 76..=79 {
            view.pointer.position = Some(Position::new(x, 5));
            assert!(hover_wanted(&view, false), "column {x}");
        }
        view.pointer.position = Some(Position::new(75, 5));
        assert!(!hover_wanted(&view, false));
        view.pointer.position = Some(Position::new(78, 12));
        assert!(!hover_wanted(&view, false), "below the track");
        view.pointer.position = Some(Position::new(78, 2));
        assert!(hover_wanted(&view, false));
        assert!(!hover_wanted(&view, true), "never under a screen reader");

        // A modal above the transcript: no scrollbar hover.
        view.interact.blocker(Rect::new(0, 0, 80, 24), 1);
        assert!(!hover_wanted(&view, false));

        let mut searching = ViewState::new();
        searching.transcript.search.open = true;
        assert!(hover_wanted(&searching, false));

        // With row hover on (the host's `hover`) a region that paints on hover asks for motion; in a multiplexer
        // (parity hover) it does not.
        let mut cards = ViewState::new();
        cards.pointer.options.hover = HoverPolicy::All;
        cards.interact.add(
            Region::new(Rect::new(0, 0, 40, 2), Target::JumpToBottom).hover(HoverStyle::Underline),
        );
        assert!(hover_wanted(&cards, false));
        cards.pointer.options.hover = HoverPolicy::Parity;
        assert!(!hover_wanted(&cards, false));
        cards.pointer.options.hover = HoverPolicy::Off;
        assert!(!hover_wanted(&cards, false));
    }

    #[test]
    fn near_a_scrollbar_at_the_left_edge_and_zero_size() {
        assert!(near_scrollbar(Rect::new(1, 0, 1, 3), Position::new(0, 1)));
        assert!(!near_scrollbar(Rect::new(1, 0, 0, 3), Position::new(1, 1)));
        assert!(!near_scrollbar(Rect::new(5, 0, 1, 0), Position::new(5, 0)));
    }
}
