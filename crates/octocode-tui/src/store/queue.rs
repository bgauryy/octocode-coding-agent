//! The queue model behind the pending-messages area (`bind-queue.ts` `QueueView`) and the queue list.
//!
//! `host.queue` is the only source of the queue: it carries every queued message whole, with the id the queue
//! list's operations take, in delivery order (steering, then follow-ups, the bridge's held lines after the session's
//! of a kind), and the compaction flag. `queue.changed` is never read for it. `QueueView` keeps the frame and answers
//! what the pending area shows: the counts, the first previews in delivery order, the overflow count and whether Enter
//! in an empty editor sends carried messages.
//!
//! The host owns delivery (`crates/octocode-tui/WIRE.md` 4.6): this file never decides what is sent. Enter in an empty
//! editor is the `submit{text: ""}` intent; the edit hold of a queued message is `status.rs` (`holdQueuedInput`).
//!
//! The area's height, draw and key checks borrow the view, so nothing is copied per frame (the host sends the whole
//! queue, which can be long).

use crate::protocol::{HostQueue, QueueItem};

use super::status::{QueueMode, QueuedItem};

/// Previews shown above the editor.
pub const PREVIEWS: usize = 3;

impl From<QueueItem> for QueuedItem {
    fn from(item: QueueItem) -> Self {
        Self {
            id: item.id,
            // WIRE.md: `steer` | `followUp`; anything else is delivered as the safe default, the next turn.
            mode: if item.mode == "followUp" {
                QueueMode::FollowUp
            } else {
                QueueMode::Steer
            },
            text: item.text,
            image_count: item.image_count,
            source: Some(item.source).filter(|source| !source.is_empty()),
            held: item.held,
            carried: item.carried,
        }
    }
}

/// The queue as the pending area and the queue list see it.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct QueueView {
    /// Every queued message in delivery order.
    items: Vec<QueuedItem>,
    next_turn: usize,
    carried: usize,
    pub compacting: bool,
}

/// One preview row: `1. Next turn: text`.
#[derive(Debug, Clone, PartialEq)]
pub struct Preview<'a> {
    pub mode: QueueMode,
    pub text: &'a str,
}

impl QueueView {
    /// Takes a `host.queue` frame (it always carries the whole state).
    pub fn apply(&mut self, frame: HostQueue) {
        let items = frame.items.into_iter().map(QueuedItem::from).collect();
        *self = Self::from_items(items, frame.compacting);
    }

    // Count once per snapshot. The renderer only visits the visible window.
    fn from_items(items: Vec<QueuedItem>, compacting: bool) -> Self {
        let mut next_turn = 0;
        let mut carried = 0;
        for item in &items {
            next_turn += usize::from(item.mode == QueueMode::Steer);
            carried += usize::from(item.carried);
        }
        Self {
            items,
            next_turn,
            carried,
            compacting,
        }
    }

    pub fn items(&self) -> &[QueuedItem] {
        &self.items
    }

    /// Messages delivered on the next turn.
    pub fn next_turn(&self) -> usize {
        self.next_turn
    }

    /// Messages delivered after the run.
    pub fn after_run(&self) -> usize {
        self.total() - self.next_turn
    }

    pub fn total(&self) -> usize {
        self.items.len()
    }

    pub fn is_empty(&self) -> bool {
        self.items.is_empty()
    }

    /// Held messages carried over a session switch.
    pub fn carried(&self) -> usize {
        self.carried
    }

    /// `enter sends` shows only with carried messages while no compaction runs.
    pub fn enter_sends(&self) -> bool {
        self.carried() > 0 && !self.compacting
    }

    /// ` · waiting for compaction` ends the hint row during compaction.
    pub fn waiting_for_compaction(&self) -> bool {
        self.compacting
    }

    /// `N queued · S next turn · F after run`; `None` when nothing waits.
    pub fn summary(&self) -> Option<String> {
        (!self.is_empty()).then(|| {
            format!(
                "{} queued · {} next turn · {} after run",
                self.total(),
                self.next_turn(),
                self.after_run()
            )
        })
    }

    /// Every message in delivery order.
    pub fn previews(&self) -> impl Iterator<Item = Preview<'_>> {
        self.items.iter().map(|item| Preview {
            mode: item.mode,
            text: item.text.as_str(),
        })
    }

    /// `… N more queued` past the shown previews.
    pub fn overflow(&self) -> Option<String> {
        let total = self.total();
        (total > PREVIEWS).then(|| {
            format!(
                "{ell} {} more queued",
                total - PREVIEWS,
                ell = crate::theme::glyphs::set().ellipsis
            )
        })
    }
}

#[cfg(test)]
impl QueueView {
    /// A view of queued messages for tests of other modules: ids `q1`, `q2`, ... in delivery order.
    pub fn of_texts(steering: &[&str], follow_up: &[&str]) -> Self {
        let item = |mode: QueueMode, text: &&str| QueuedItem {
            id: String::new(),
            mode,
            text: (*text).to_string(),
            image_count: 0,
            source: Some("interactive".to_string()),
            held: None,
            carried: false,
        };
        let mut items: Vec<QueuedItem> = steering
            .iter()
            .map(|text| item(QueueMode::Steer, text))
            .chain(follow_up.iter().map(|text| item(QueueMode::FollowUp, text)))
            .collect();
        for (index, item) in items.iter_mut().enumerate() {
            item.id = format!("q{}", index + 1);
        }
        Self::from_items(items, false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{Action, Store};
    use serde_json::json;

    fn frame(value: serde_json::Value) -> HostQueue {
        serde_json::from_value(value).expect("frame")
    }

    /// One `host.queue` item; the id is its position.
    fn item(id: &str, mode: &str, text: &str, carried: bool) -> serde_json::Value {
        json!({ "id": id, "mode": mode, "text": text, "imageCount": 0, "source": "interactive", "carried": carried })
    }

    #[test]
    fn replacement_with_the_same_size_refreshes_counts() {
        let mut view = QueueView::of_texts(&["first"], &[]);
        view.apply(frame(
            json!({"items": [item("q1", "followUp", "first", true)]}),
        ));
        assert_eq!(
            (view.next_turn(), view.after_run(), view.carried()),
            (0, 1, 1)
        );
        view.apply(frame(json!({"items": []})));
        assert_eq!(
            (view.next_turn(), view.after_run(), view.carried()),
            (0, 0, 0)
        );
    }

    #[test]
    fn counts_merge_held_messages_by_mode() {
        let mut view = QueueView::default();
        view.apply(frame(json!({
            "items": [
                item("q1", "steer", "a", false),
                item("held-1", "steer", "h1", false),
                item("q2", "followUp", "b", false),
                item("q3", "followUp", "c", false),
                item("held-2", "followUp", "h2", true),
            ],
            "compacting": true
        })));
        assert_eq!(
            (view.total(), view.next_turn(), view.after_run()),
            (5, 2, 3)
        );
        assert_eq!(
            view.summary().as_deref(),
            Some("5 queued · 2 next turn · 3 after run")
        );
        let order: Vec<_> = view.previews().map(|p| p.text).collect();
        assert_eq!(order, ["a", "h1", "b", "c", "h2"]);
        assert_eq!(view.overflow().as_deref(), Some("… 2 more queued"));
    }

    #[test]
    fn enter_sends_only_with_carried_messages_outside_compaction() {
        let mut view = QueueView::default();
        let carried = |compacting| {
            frame(json!({
                "items": [item("held-1", "steer", "x", true)],
                "compacting": compacting
            }))
        };
        view.apply(carried(false));
        assert!(view.enter_sends() && !view.waiting_for_compaction());
        view.apply(carried(true));
        assert!(!view.enter_sends() && view.waiting_for_compaction());
        view.apply(frame(json!({
            "items": [item("held-1", "steer", "x", false)]
        })));
        assert!(!view.enter_sends());
    }

    #[test]
    fn an_unknown_mode_is_the_next_turn() {
        let mut view = QueueView::default();
        view.apply(frame(json!({ "items": [item("q1", "weird", "x", false)] })));
        assert_eq!(view.items[0].mode, QueueMode::Steer);
    }

    #[test]
    fn nothing_queued_has_no_summary() {
        let view = QueueView::default();
        assert!(view.is_empty() && view.summary().is_none() && view.overflow().is_none());
    }

    #[test]
    fn each_host_queue_frame_replaces_the_whole_queue() {
        let mut view = QueueView::default();
        view.apply(frame(
            json!({ "items": [item("q9", "followUp", "x", false)] }),
        ));
        assert_eq!(
            (view.total(), view.next_turn(), view.items[0].id.as_str()),
            (1, 0, "q9")
        );
        view.apply(frame(json!({})));
        assert!(view.is_empty());
    }

    #[test]
    fn a_host_queue_frame_reaches_the_store_and_the_area() {
        let mut store = Store::new();
        let parsed: crate::protocol::HostFrame = serde_json::from_value(json!({
            "type": "host.queue",
            "items": [item("q1", "steer", "s", false), item("held-1", "followUp", "later", false)],
            "compacting": true
        }))
        .expect("host frame");
        let effects = crate::store::reduce(&mut store, Action::Host(parsed));
        assert!(effects.is_empty(), "{effects:?}");
        let (lines, _) = rows(&store, 80);
        assert_eq!(
            lines,
            [
                "",
                " 2 queued · 1 next turn · 1 after run",
                " 1. Next turn: s",
                " 2. After run: later",
                " ↳ ↑ manage · alt+up restores last · esc restores all · waiting for compaction",
            ]
        );
    }

    use ratatui::buffer::Buffer;
    use ratatui::layout::Rect;
    use std::time::Instant;

    use crate::theme::{ColorMode, Theme};
    use crate::ui::ViewState;
    use crate::ui::component::{Component, Ctx};
    use crate::ui::interact::Target;
    use crate::ui::queue::QueueArea;

    fn rows(store: &Store, width: u16) -> (Vec<String>, ViewState) {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let ctx = Ctx::new(store, &theme, Instant::now(), 0.0);
        let height = QueueArea.desired_height(&ctx, width);
        let area = Rect::new(0, 0, width, height);
        let mut buf = Buffer::empty(area);
        let mut view = ViewState::new();
        QueueArea.render(&ctx, area, &mut buf, &mut view);
        let lines = (0..height)
            .map(|y| {
                let mut row = String::new();
                let mut x = 0;
                while x < width {
                    let symbol = buf[(x, y)].symbol();
                    x += u16::try_from(crate::text::str_width(symbol).max(1)).unwrap_or(1);
                    row.push_str(symbol);
                }
                row.trim_end().to_string()
            })
            .collect();
        (lines, view)
    }

    fn host_store(value: serde_json::Value) -> Store {
        let mut store = Store::new();
        store.status.queue_view.apply(frame(value));
        store
    }

    #[test]
    fn the_area_shows_held_messages_and_the_enter_hint() {
        let store = host_store(json!({
            "items": [
                item("q1", "steer", "fix the test", false),
                item("held-1", "steer", "日本語 docs", true),
                item("q2", "followUp", "lint", false),
            ]
        }));
        let (lines, view) = rows(&store, 80);
        assert_eq!(
            lines,
            [
                "",
                " 3 queued · 2 next turn · 1 after run",
                " 1. Next turn: fix the test",
                " 2. Next turn: 日本語 docs",
                " 3. After run: lint",
                " ↳ enter sends · ↑ manage · alt+up restores last · esc restores all",
            ]
        );
        assert!(view.interact.by_target(&Target::QueueItem(2)).is_some());
        assert!(view.interact.by_target(&Target::QueueItem(3)).is_none());
    }

    #[test]
    fn wide_text_is_cut_on_cell_boundaries_at_every_width() {
        let store = host_store(json!({
            "items": [
                item("q1", "steer", "日本語のテキストを直す", false),
                item("held-1", "followUp", "🦀 docs\nand\tmore", true),
            ]
        }));
        for width in [20u16, 40, 80, 100] {
            let (lines, _) = rows(&store, width);
            assert_eq!(lines.len(), 5, "{width}: {lines:?}");
            for line in &lines {
                assert!(
                    crate::text::str_width(line) <= usize::from(width),
                    "{width}: {line:?}"
                );
            }
        }
        let (narrow, _) = rows(&store, 20);
        assert_eq!(
            narrow,
            [
                "",
                " 2 queued · 1 next…",
                " 1. Next turn: 日…",
                " 2. After run: 🦀 …",
                " ↳ enter sends · ↑…",
            ]
        );
        let (wide, _) = rows(&store, 100);
        assert_eq!(wide[2], " 1. Next turn: 日本語のテキストを直す");
        // Line breaks and tabs fold into single spaces (`oneLine`).
        assert_eq!(wide[3], " 2. After run: 🦀 docs and more");
    }

    #[test]
    fn compaction_hides_enter_and_adds_the_wait_note_at_narrow_widths() {
        let store = host_store(json!({
            "items": [item("held-1", "followUp", "x", true)], "compacting": true
        }));
        for width in [20u16, 40, 100] {
            let (lines, _) = rows(&store, width);
            assert!(
                lines.iter().all(|line| !line.contains("enter sends")),
                "{lines:?}"
            );
            assert!(
                lines
                    .iter()
                    .all(|line| crate::text::str_width(line) <= usize::from(width))
            );
        }
        let (lines, _) = rows(&store, 100);
        assert!(
            lines
                .last()
                .is_some_and(|l| l.contains("waiting for compaction")),
            "{lines:?}"
        );
    }

    #[test]
    fn many_messages_collapse_into_the_overflow_row() {
        let items: Vec<_> = ["1", "2", "3", "4", "5"]
            .iter()
            .map(|text| item(text, "steer", text, false))
            .collect();
        let store = host_store(json!({ "items": items }));
        let (lines, _) = rows(&store, 80);
        assert_eq!(lines[5].trim(), "… 2 more queued");
    }

    #[test]
    fn up_opens_the_list_for_held_messages_only() {
        let store = host_store(json!({
            "items": [item("held-1", "steer", "x", false)]
        }));
        assert!(crate::ui::queue::open_list(&store).is_some());
        assert!(crate::ui::queue::open_list(&Store::new()).is_none());
    }
}
