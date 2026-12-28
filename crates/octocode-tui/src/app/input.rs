//! Terminal events to actions: every crossterm `Event` (keys with press/repeat/release and SUPER, mouse
//! down/up/drag for left/right/middle, motion, vertical and horizontal wheel, resize, focus, paste), coalesced per
//! drained batch and routed through the layer stack (`ui::layers`) and the pointer state machine (`ui::pointer`).
//!
//! Rules: the host's settings pick the optional pointer behaviours before every event
//! (`PointerOptions::for_store`: row hover with the host's `hover`, which it turns off inside a multiplexer and under
//! a screen reader; tooltips, menus, middle click and the horizontal wheel only with `extras`); a key release acts only when a `release` chord is bound to it (never twice on press and
//! release); motion is coalesced to the last `Moved` of a batch and requests a frame only when the hovered region
//! changes (or a drag moves); resizes keep only the last and redraw after the Node debounce (`ResizeDebounce`), and the
//! new size applies only then (`Client::due_resize`), so frames inside a burst keep the drawn size; focus
//! loss, and handing the mouse to the terminal, end every gesture: presses, drags, hover, the click history, the
//! context menu and the transcript's drag selection, auto-scroll and held-back wheel lines (components read
//! `Ctx.focused` for animation); a paste is one atomic action. An open context menu is modal for keys and pointer.
//! With the mouse released, a burst of Up/Down arrows (the terminal's alternate-scroll wheel) scrolls the transcript
//! instead of moving the caret (`arrow-burst.ts`).
//!
//! Events come from the client's own decoder (`terminal::input`): two Escape presses in one read are two Escapes
//! (`splitDoubleEscape`), as in Node.

use std::time::{Duration, Instant};

use ratatui::crossterm::event::{
    Event, KeyCode, KeyEvent, KeyEventKind, KeyModifiers, MouseEventKind,
};
use ratatui::layout::Position;

use crate::store::{Action, Store};
use crate::ui::interact::Target;
use crate::ui::pointer::PointerOptions;
use crate::ui::{PointerEvent, ViewState, layers, transcript};

use super::timing::InputTiming;

/// Whether and when the loop must draw after an event.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Redraw {
    #[default]
    None,
    Now,
    In(Duration),
}

impl Redraw {
    /// The more urgent of two.
    pub fn merge(self, other: Self) -> Self {
        match (self, other) {
            (Self::Now, _) | (_, Self::Now) => Self::Now,
            (Self::In(a), Self::In(b)) => Self::In(a.min(b)),
            (Self::In(delay), Self::None) | (Self::None, Self::In(delay)) => Self::In(delay),
            (Self::None, Self::None) => Self::None,
        }
    }
}

/// What one event produced.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct InputOutcome {
    pub actions: Vec<Action>,
    pub redraw: Redraw,
    /// Focus came back: the loop re-asserts terminal modes.
    pub focus_gained: bool,
}

fn is_motion(event: &Event) -> bool {
    matches!(event, Event::Mouse(mouse) if mouse.kind == MouseEventKind::Moved)
}

fn is_drag(event: &Event) -> bool {
    matches!(event, Event::Mouse(mouse) if matches!(mouse.kind, MouseEventKind::Drag(_)))
}

/// Coalesces a drained batch: a `Moved` followed by another `Moved` (with no other mouse event between) is dropped,
/// consecutive drags keep the last, and only the last `Resize` stays.
pub fn coalesce(events: Vec<Event>) -> Vec<Event> {
    let last_resize = events
        .iter()
        .rposition(|event| matches!(event, Event::Resize(..)));
    let mut out: Vec<Event> = Vec::with_capacity(events.len());
    for (index, event) in events.into_iter().enumerate() {
        if matches!(event, Event::Resize(..)) && Some(index) != last_resize {
            continue;
        }
        if let Some(previous) = out.last()
            && ((is_motion(previous) && is_motion(&event))
                || (is_drag(previous) && is_drag(&event)))
        {
            out.pop();
        }
        out.push(event);
    }
    out
}

/// Handles one (coalesced) event.
pub fn handle_event(
    event: Event,
    view: &mut ViewState,
    timing: &mut InputTiming,
    store: &Store,
    now: Instant,
) -> InputOutcome {
    // The host decides the optional pointer behaviours; a `host.settings` frame takes effect on the next event.
    view.pointer.options = PointerOptions::for_store(store);
    let mut outcome = InputOutcome::default();
    match event {
        Event::Key(key) => {
            if key.kind == KeyEventKind::Release && !store.keymap.wants_release(&key) {
                return outcome;
            }
            outcome.redraw = Redraw::Now;
            if let Some(actions) = view.pointer.menu_key(&key, store) {
                outcome.actions = actions;
                return outcome;
            }
            if let Some(actions) = wheel_arrow(view, timing, &key, store, now) {
                outcome.actions = actions;
                return outcome;
            }
            let actions = layers::route_key(view, &key, store, now);
            // Handing the mouse to the terminal ends every gesture: no report of their release will come.
            if actions.contains(&Action::SetMouseCapture(false)) {
                outcome.actions = release_pointer(view, timing, store);
            }
            outcome.actions.extend(actions);
        }
        Event::Mouse(mouse) => {
            if !store.app.mouse_capture {
                view.pointer.close_menu();
                return outcome;
            }
            let update = view.pointer.handle(&mouse, &view.interact, now);
            if update.stranded {
                // A drag whose release was lost: the transcript drops its selection drag and auto-scroll.
                transcript::focus_lost(view);
            }
            let mut changed = update.redraw;
            for pointer_event in &update.events {
                let actions = route(view, pointer_event, store);
                // Anything other than hover enter/leave can change view state (scroll, selection).
                if !matches!(
                    pointer_event,
                    PointerEvent::Enter { .. } | PointerEvent::Leave { .. }
                ) {
                    changed = true;
                }
                outcome.actions.extend(actions);
            }
            outcome.redraw = if changed { Redraw::Now } else { Redraw::None };
        }
        // The size itself applies when this frame is due (`Client::due_resize`).
        Event::Resize(..) => {
            view.invalidate_next_steps_layout();
            outcome.redraw = Redraw::In(timing.resize.delay(now));
        }
        Event::FocusGained => {
            outcome.actions.push(Action::Focus(true));
            outcome.redraw = Redraw::Now;
            outcome.focus_gained = true;
        }
        Event::FocusLost => {
            outcome.actions = release_pointer(view, timing, store);
            outcome.actions.push(Action::Focus(false));
            outcome.redraw = Redraw::Now;
        }
        Event::Paste(text) => {
            outcome.actions = layers::route_paste(view, text, store);
            outcome.redraw = Redraw::Now;
        }
    }
    outcome
}

/// Ends every pointer gesture (focus lost, the mouse handed to the terminal; `pointer-input.ts:50-73`): the pointer
/// machine drops the press, drag, hover, click history and menu, a scrollbar drag hears its end, and the transcript
/// drops a drag selection (nothing is copied), its auto-scroll and the held-back wheel lines.
fn release_pointer(view: &mut ViewState, timing: &mut InputTiming, store: &Store) -> Vec<Action> {
    let mut actions = Vec::new();
    timing.arrows.reset();
    for pointer_event in view.pointer.focus_lost() {
        actions.extend(layers::route_pointer(view, &pointer_event, store));
    }
    transcript::focus_lost(view);
    actions
}

/// A pointer event: the open context menu first (it covers the screen), a right click may open one (never over a
/// modal layer), then the usual routes.
fn route(view: &mut ViewState, event: &PointerEvent, store: &Store) -> Vec<Action> {
    let right_click = matches!(event, PointerEvent::RightClick { .. });
    if (view.pointer.menu.is_some() || (right_click && !view.layers.has_modal()))
        && let Some(actions) = view.pointer.menu_pointer_with_selection(
            event,
            store,
            right_click
                .then(|| view.transcript.selection_text(store))
                .flatten(),
        )
    {
        return actions;
    }
    layers::route_pointer(view, event, store)
}

/// The wheel arriving as arrow keys (`arrow-burst.ts`): with the mouse released, a plain Up or Down less than 5 ms
/// after the previous arrow scrolls the transcript. The first arrow of a burst still moves the caret: Node holds it
/// for 5 ms, and this loop has no timer to deliver a held key. Only where arrows recall history: the editor (no
/// layer, no completion list, no search box).
fn wheel_arrow(
    view: &mut ViewState,
    timing: &mut InputTiming,
    key: &KeyEvent,
    store: &Store,
    now: Instant,
) -> Option<Vec<Action>> {
    let direction: i16 = match key.code {
        KeyCode::Up => -1,
        KeyCode::Down => 1,
        _ => return None,
    };
    if key.modifiers != KeyModifiers::NONE
        || key.kind != KeyEventKind::Press
        || store.app.mouse_capture
        || !view.layers.is_empty()
        || view.popup.is_open()
        || view.transcript.search.open
    {
        return None;
    }
    if !timing.arrows.observe(now) {
        return None;
    }
    let event = PointerEvent::Scroll {
        target: Some(Target::Transcript),
        pos: view.pointer.position.unwrap_or(Position { x: 0, y: 0 }),
        dx: 0,
        dy: direction,
    };
    Some(layers::route_pointer(view, &event, store))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::timing::RESIZE_LONE;
    use crate::store::reduce;
    use crate::theme::Theme;
    use crate::ui::interact::{HoverPolicy, HoverStyle, Region, Target};
    use ratatui::buffer::Buffer;
    use ratatui::crossterm::event::{MouseButton, MouseEvent};
    use ratatui::layout::Rect;

    fn moved(x: u16, y: u16) -> Event {
        mouse(MouseEventKind::Moved, x, y)
    }

    fn mouse(kind: MouseEventKind, x: u16, y: u16) -> Event {
        Event::Mouse(MouseEvent {
            kind,
            column: x,
            row: y,
            modifiers: KeyModifiers::NONE,
        })
    }

    #[test]
    fn coalesces_motion_and_resizes() {
        let click = mouse(MouseEventKind::Down(MouseButton::Left), 1, 1);
        let events = vec![
            moved(1, 1),
            moved(2, 1),
            Event::Resize(80, 20),
            moved(3, 1),
            click.clone(),
            moved(4, 1),
            Event::Resize(90, 30),
        ];
        let out = coalesce(events);
        // The dropped resize does not separate the moves around it.
        assert_eq!(
            out,
            vec![moved(3, 1), click, moved(4, 1), Event::Resize(90, 30)]
        );
    }

    #[test]
    fn motion_inside_one_region_requests_no_frame() {
        let mut timing = InputTiming::default();
        let store = Store::new();
        let mut view = ViewState::new();
        view.interact.add(
            Region::new(Rect::new(0, 0, 40, 1), Target::JumpToBottom).hover(HoverStyle::Underline),
        );
        let now = Instant::now();
        let first = handle_event(moved(1, 0), &mut view, &mut timing, &store, now);
        assert_eq!(
            first.redraw,
            Redraw::Now,
            "entering a region repaints its hover"
        );
        let batch = coalesce((2..30).map(|x| moved(x, 0)).collect());
        assert_eq!(batch.len(), 1);
        for event in batch {
            assert_eq!(
                handle_event(event, &mut view, &mut timing, &store, now).redraw,
                Redraw::None
            );
        }
        // Over inert cells: no region, no frame after the first leave.
        let leave = handle_event(moved(60, 5), &mut view, &mut timing, &store, now);
        assert_eq!(leave.redraw, Redraw::Now);
        assert_eq!(
            handle_event(moved(61, 6), &mut view, &mut timing, &store, now).redraw,
            Redraw::None
        );
    }

    #[test]
    fn the_host_settings_pick_the_pointer_options_on_every_event() {
        let mut timing = InputTiming::default();
        let mut store = Store::new();
        let mut view = ViewState::new();
        let now = Instant::now();
        handle_event(moved(1, 1), &mut view, &mut timing, &store, now);
        assert_eq!(view.pointer.options.hover, HoverPolicy::Parity);
        assert!(!view.pointer.options.context_menus);
        store.session.meta.settings.hover = true;
        handle_event(moved(2, 1), &mut view, &mut timing, &store, now);
        assert_eq!(view.pointer.options.hover, HoverPolicy::All);
        store.session.meta.settings.extras = true;
        handle_event(
            Event::Key(KeyEvent::new(KeyCode::Char('a'), KeyModifiers::NONE)),
            &mut view,
            &mut timing,
            &store,
            now,
        );
        assert_eq!(view.pointer.options.hover, HoverPolicy::All);
        assert!(view.pointer.options.context_menus);
        store.session.meta.settings.screen_reader = true;
        handle_event(Event::FocusGained, &mut view, &mut timing, &store, now);
        assert_eq!(view.pointer.options.hover, HoverPolicy::Off);
    }

    #[test]
    fn key_releases_do_not_act_twice() {
        let mut timing = InputTiming::default();
        let store = Store::new();
        let mut view = ViewState::new();
        let press = KeyEvent::new(KeyCode::Char('a'), KeyModifiers::NONE);
        let release = KeyEvent::new_with_kind(
            KeyCode::Char('a'),
            KeyModifiers::NONE,
            KeyEventKind::Release,
        );
        let pressed = handle_event(
            Event::Key(press),
            &mut view,
            &mut timing,
            &store,
            Instant::now(),
        );
        assert_eq!(pressed.actions.len(), 1);
        let released = handle_event(
            Event::Key(release),
            &mut view,
            &mut timing,
            &store,
            Instant::now(),
        );
        assert!(released.actions.is_empty());
        assert_eq!(released.redraw, Redraw::None);
    }

    #[test]
    fn a_modal_blocker_stops_clicks_beneath() {
        let mut timing = InputTiming::default();
        let store = Store::new();
        let mut view = ViewState::new();
        view.interact.add(Region::new(
            Rect::new(0, 0, 40, 1),
            Target::Link {
                url: "https://example.com".to_string(),
            },
        ));
        view.interact.set_z(100);
        view.interact.blocker(Rect::new(0, 0, 80, 24), 9);
        let down = mouse(MouseEventKind::Down(MouseButton::Left), 2, 0);
        let up = mouse(MouseEventKind::Up(MouseButton::Left), 2, 0);
        handle_event(down, &mut view, &mut timing, &store, Instant::now());
        let clicked = handle_event(up, &mut view, &mut timing, &store, Instant::now());
        assert!(
            clicked.actions.is_empty(),
            "the link under the modal must not open: {:?}",
            clicked.actions
        );
    }

    fn key_press(code: KeyCode) -> Event {
        Event::Key(KeyEvent::new(code, KeyModifiers::NONE))
    }

    #[test]
    fn resizes_use_the_node_debounce() {
        let mut timing = InputTiming::default();
        let store = Store::new();
        let mut view = ViewState::new();
        let t0 = Instant::now();
        let first = handle_event(Event::Resize(100, 30), &mut view, &mut timing, &store, t0);
        assert_eq!(first.redraw, Redraw::In(RESIZE_LONE));
        assert!(first.actions.is_empty(), "the size waits for the debounce");
        // Before the first frame: the burst keeps its 12 ms deadline.
        let early = handle_event(
            Event::Resize(101, 30),
            &mut view,
            &mut timing,
            &store,
            t0 + Duration::from_millis(10),
        );
        assert_eq!(early.redraw, Redraw::In(Duration::from_millis(2)));
        // After it: the burst waits 80 ms from the latest resize.
        let later = handle_event(
            Event::Resize(102, 30),
            &mut view,
            &mut timing,
            &store,
            t0 + Duration::from_millis(20),
        );
        assert_eq!(later.redraw, Redraw::In(crate::app::timing::RESIZE_BURST));
    }

    fn key_event(code: KeyCode, modifiers: KeyModifiers, kind: KeyEventKind) -> Event {
        Event::Key(KeyEvent::new_with_kind(code, modifiers, kind))
    }

    /// A held Ctrl+C, Esc or Ctrl+D (kitty repeat events) acts once: the autorepeat is not a deliberate second press,
    /// so it never exits or opens the double-Esc picker.
    #[test]
    fn held_exit_and_escape_keys_act_once() {
        let mut timing = InputTiming::default();
        let mut store = Store::new();
        store.session.meta.settings.double_escape_action = "tree".to_string();
        let mut view = ViewState::new();
        let now = Instant::now();
        let mut feed = |event: Event, view: &mut ViewState, at: Duration| {
            handle_event(event, view, &mut timing, &store, now + at).actions
        };
        let ctrl_c = |kind| key_event(KeyCode::Char('c'), KeyModifiers::CONTROL, kind);
        let first = feed(ctrl_c(KeyEventKind::Press), &mut view, Duration::ZERO);
        assert!(!first.contains(&Action::Quit));
        let held = feed(
            ctrl_c(KeyEventKind::Repeat),
            &mut view,
            Duration::from_millis(400),
        );
        assert!(!held.contains(&Action::Quit), "{held:?}");
        // A real second press within the window still exits.
        let second = feed(
            ctrl_c(KeyEventKind::Press),
            &mut view,
            Duration::from_millis(500),
        );
        assert!(second.contains(&Action::Quit));

        let mut view = ViewState::new();
        let esc = |kind| key_event(KeyCode::Esc, KeyModifiers::NONE, kind);
        feed(esc(KeyEventKind::Press), &mut view, Duration::from_secs(5));
        let held = feed(
            esc(KeyEventKind::Repeat),
            &mut view,
            Duration::from_millis(5_100),
        );
        assert!(
            !held.contains(&Action::Overlay(crate::store::OverlayAction::Open(
                crate::store::OverlayKind::TreePicker
            ))),
            "{held:?}"
        );

        let ctrl_d = |kind| key_event(KeyCode::Char('d'), KeyModifiers::CONTROL, kind);
        let held = feed(
            ctrl_d(KeyEventKind::Repeat),
            &mut view,
            Duration::from_secs(10),
        );
        assert!(!held.contains(&Action::Quit), "{held:?}");
        let pressed = feed(
            ctrl_d(KeyEventKind::Press),
            &mut view,
            Duration::from_secs(10),
        );
        assert!(pressed.contains(&Action::Quit));
    }

    #[test]
    fn focus_loss_drops_hover_and_the_menu() {
        let mut timing = InputTiming::default();
        let store = Store::new();
        let mut view = ViewState::new();
        view.interact
            .add(Region::new(Rect::new(0, 0, 40, 1), Target::JumpToBottom));
        let now = Instant::now();
        handle_event(moved(1, 0), &mut view, &mut timing, &store, now);
        assert!(view.pointer.hovered.is_some());
        view.pointer.menu = Some(crate::ui::pointer::ContextMenu {
            anchor: Position { x: 1, y: 1 },
            items: Vec::new(),
            selected: 0,
        });
        let out = handle_event(Event::FocusLost, &mut view, &mut timing, &store, now);
        assert!(view.pointer.hovered.is_none());
        assert!(view.pointer.menu.is_none());
        assert!(out.actions.contains(&Action::Focus(false)));
    }

    /// The demo session drawn once at `width` x `height`, so the transcript has rows and regions.
    fn demo(width: u16, height: u16) -> (Store, ViewState, Rect) {
        let mut store = Store::new();
        store.app.demo = true;
        for action in super::super::demo::initial_actions() {
            reduce(&mut store, action);
        }
        let mut view = ViewState::new();
        let area = Rect::new(0, 0, width, height);
        draw(&store, &mut view, area);
        (store, view, area)
    }

    fn draw(store: &Store, view: &mut ViewState, area: Rect) -> Buffer {
        let theme = Theme::default();
        let mut buf = Buffer::empty(area);
        crate::ui::render_root(store, &theme, view, area, &mut buf, Instant::now(), 0.0);
        buf
    }

    /// Starts a selection drag on a transcript row (the lowest one that holds text); returns where it was pressed.
    fn start_selection(store: &Store, view: &mut ViewState) -> Position {
        let body = view
            .interact
            .by_target(&Target::Transcript)
            .map(|region| region.rect)
            .unwrap_or_default();
        let now = Instant::now();
        for y in (body.y..body.bottom()).rev() {
            let origin = Position { x: body.x + 2, y };
            handle_event(
                mouse(MouseEventKind::Down(MouseButton::Left), origin.x, y),
                view,
                &mut InputTiming::default(),
                store,
                now,
            );
            handle_event(
                mouse(MouseEventKind::Drag(MouseButton::Left), origin.x + 6, y),
                view,
                &mut InputTiming::default(),
                store,
                now,
            );
            if view.transcript.selection.dragging {
                return origin;
            }
            handle_event(
                mouse(MouseEventKind::Up(MouseButton::Left), origin.x + 6, y),
                view,
                &mut InputTiming::default(),
                store,
                now,
            );
        }
        panic!("no transcript row takes a selection drag");
    }

    #[test]
    fn focus_loss_ends_a_transcript_selection_drag_without_copying() {
        let mut timing = InputTiming::default();
        for (width, height) in [(40u16, 24u16), (100, 40)] {
            let (store, mut view, _) = demo(width, height);
            start_selection(&store, &mut view);
            assert!(
                view.transcript.selection.dragging,
                "the drag started at {width}x{height}"
            );
            let out = handle_event(
                Event::FocusLost,
                &mut view,
                &mut timing,
                &store,
                Instant::now(),
            );
            assert!(!view.transcript.selection.dragging);
            assert!(!view.transcript.auto_scroll.is_active());
            assert!(
                out.actions
                    .iter()
                    .all(|action| !matches!(action, Action::Copy(_))),
                "{:?}",
                out.actions
            );
        }
    }

    #[test]
    fn a_lost_release_ends_the_selection_drag_on_the_next_motion() {
        let mut timing = InputTiming::default();
        let (store, mut view, _) = demo(80, 30);
        let origin = start_selection(&store, &mut view);
        assert!(view.transcript.selection.dragging);
        let out = handle_event(
            moved(origin.x + 8, origin.y),
            &mut view,
            &mut timing,
            &store,
            Instant::now(),
        );
        assert!(!view.transcript.selection.dragging);
        assert_eq!(out.redraw, Redraw::Now);
        assert!(
            out.actions
                .iter()
                .all(|action| !matches!(action, Action::Copy(_)))
        );
    }

    #[test]
    fn handing_the_mouse_to_the_terminal_ends_every_gesture() {
        let mut timing = InputTiming::default();
        let (store, mut view, _) = demo(80, 30);
        start_selection(&store, &mut view);
        assert!(view.transcript.selection.dragging);
        let alt_m = Event::Key(KeyEvent::new(KeyCode::Char('m'), KeyModifiers::ALT));
        let out = handle_event(alt_m, &mut view, &mut timing, &store, Instant::now());
        assert!(out.actions.contains(&Action::SetMouseCapture(false)));
        assert!(!view.transcript.selection.dragging);
        assert!(!view.pointer.is_dragging());
        assert!(view.pointer.hovered.is_none());
    }

    #[test]
    fn the_wheel_over_the_editor_scrolls_the_transcript() {
        let mut timing = InputTiming::default();
        let (store, mut view, _) = demo(80, 24);
        let editor = view
            .interact
            .by_target(&Target::Editor)
            .map(|region| region.rect)
            .unwrap_or_default();
        assert!(editor.height > 0, "the editor registered its region");
        assert_eq!(view.transcript.scroll.pending, 0);
        let out = handle_event(
            mouse(MouseEventKind::ScrollUp, editor.x + 1, editor.y),
            &mut view,
            &mut timing,
            &store,
            Instant::now(),
        );
        assert_eq!(out.redraw, Redraw::Now);
        assert!(
            view.transcript.scroll.pending < 0 || !view.transcript.scroll.follow,
            "the wheel over the editor reached the transcript: {:?}",
            view.transcript.scroll
        );
    }

    #[test]
    fn a_right_click_opens_a_menu_only_when_the_host_enables_it_and_clicks_pick_rows() {
        let mut timing = InputTiming::default();
        let mut store = Store::new();
        let mut view = ViewState::new();
        // A link registered the usual way: click and hover only.
        view.interact.add(Region::new(
            Rect::new(0, 0, 40, 1),
            Target::Link {
                url: "https://example.com".to_string(),
            },
        ));
        let now = Instant::now();
        handle_event(
            mouse(MouseEventKind::Down(MouseButton::Right), 3, 0),
            &mut view,
            &mut timing,
            &store,
            now,
        );
        assert!(view.pointer.menu.is_none(), "menus are off by default");
        store.session.meta.settings.extras = true;
        handle_event(
            mouse(MouseEventKind::Down(MouseButton::Right), 3, 0),
            &mut view,
            &mut timing,
            &store,
            now,
        );
        assert!(view.pointer.menu.is_some());
        // The menu is modal for keys: Escape closes it and nothing else happens.
        let esc = handle_event(key_press(KeyCode::Esc), &mut view, &mut timing, &store, now);
        assert!(esc.actions.is_empty());
        assert!(view.pointer.menu.is_none());
    }

    fn is_editor(action: &Action) -> bool {
        matches!(action, Action::Editor(_))
    }

    #[test]
    fn arrows_scroll_only_in_a_burst_with_the_mouse_released() {
        let mut timing = InputTiming::default();
        let mut store = Store::new();
        let mut view = ViewState::new();
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        // Mouse captured: arrows are keys, always.
        handle_event(
            key_press(KeyCode::Up),
            &mut view,
            &mut timing,
            &store,
            at(0),
        );
        let captured = handle_event(
            key_press(KeyCode::Up),
            &mut view,
            &mut timing,
            &store,
            at(1),
        );
        assert!(
            captured.actions.iter().any(is_editor),
            "{:?}",
            captured.actions
        );
        store.app.mouse_capture = false;
        let first = handle_event(
            key_press(KeyCode::Up),
            &mut view,
            &mut timing,
            &store,
            at(100),
        );
        let second = handle_event(
            key_press(KeyCode::Up),
            &mut view,
            &mut timing,
            &store,
            at(102),
        );
        // Either direction continues the burst.
        let third = handle_event(
            key_press(KeyCode::Down),
            &mut view,
            &mut timing,
            &store,
            at(104),
        );
        // The first reaches the editor; the rest continue the burst and do not.
        assert!(first.actions.iter().any(is_editor), "{:?}", first.actions);
        assert!(
            !second.actions.iter().any(is_editor),
            "{:?}",
            second.actions
        );
        assert!(!third.actions.iter().any(is_editor), "{:?}", third.actions);
        // A slow arrow is a key again.
        let slow = handle_event(
            key_press(KeyCode::Up),
            &mut view,
            &mut timing,
            &store,
            at(500),
        );
        assert!(slow.actions.iter().any(is_editor));
        // With transcript search open, arrows stay keys: a fast pair does not scroll.
        view.transcript.search.open = true;
        let pending = view.transcript.scroll.pending;
        handle_event(
            key_press(KeyCode::Up),
            &mut view,
            &mut timing,
            &store,
            at(600),
        );
        handle_event(
            key_press(KeyCode::Up),
            &mut view,
            &mut timing,
            &store,
            at(601),
        );
        assert_eq!(view.transcript.scroll.pending, pending);
    }
}
