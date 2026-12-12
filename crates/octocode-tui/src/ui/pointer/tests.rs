use super::*;
use crate::store::TranscriptAction;
use crate::ui::interact::Region;
use ratatui::style::Modifier;

fn mouse(kind: MouseEventKind, x: u16, y: u16) -> MouseEvent {
    MouseEvent {
        kind,
        column: x,
        row: y,
        modifiers: KeyModifiers::NONE,
    }
}

fn registry() -> InteractionRegistry {
    let mut registry = InteractionRegistry::default();
    registry.add(Region::scrollable(
        Rect::new(0, 0, 80, 20),
        Target::Transcript,
    ));
    registry.add(Region::new(Rect::new(0, 3, 40, 1), Target::JumpToBottom));
    registry
}

fn click(
    state: &mut PointerState,
    registry: &InteractionRegistry,
    at: Instant,
) -> Vec<PointerEvent> {
    state.handle(
        &mouse(MouseEventKind::Down(MouseButton::Left), 5, 3),
        registry,
        at,
    );
    state
        .handle(
            &mouse(MouseEventKind::Up(MouseButton::Left), 5, 3),
            registry,
            at,
        )
        .events
}

#[test]
fn counts_double_and_triple_clicks_within_500ms() {
    let registry = registry();
    let mut state = PointerState::default();
    let start = Instant::now();
    let pos = Position { x: 5, y: 3 };
    assert_eq!(
        click(&mut state, &registry, start),
        vec![PointerEvent::Click {
            target: Target::JumpToBottom,
            pos
        }]
    );
    assert_eq!(
        click(&mut state, &registry, start + Duration::from_millis(200)),
        vec![PointerEvent::DoubleClick {
            target: Target::JumpToBottom,
            pos
        }]
    );
    assert_eq!(
        click(&mut state, &registry, start + Duration::from_millis(350)),
        vec![PointerEvent::TripleClick {
            target: Target::JumpToBottom,
            pos
        }]
    );
    // The cycle wraps: a fourth click in time is a single again.
    assert_eq!(
        click(&mut state, &registry, start + Duration::from_millis(600)),
        vec![PointerEvent::Click {
            target: Target::JumpToBottom,
            pos
        }]
    );
    // Too slow: a fresh single click.
    assert_eq!(
        click(&mut state, &registry, start + Duration::from_millis(1_200)),
        vec![PointerEvent::Click {
            target: Target::JumpToBottom,
            pos
        }]
    );
}

#[test]
fn a_drag_starts_only_past_the_threshold() {
    let registry = registry();
    let mut state = PointerState::default();
    let now = Instant::now();
    state.handle(
        &mouse(MouseEventKind::Down(MouseButton::Left), 10, 10),
        &registry,
        now,
    );
    let same_cell = state.handle(
        &mouse(MouseEventKind::Drag(MouseButton::Left), 10, 10),
        &registry,
        now,
    );
    assert!(same_cell.events.is_empty());
    assert!(!same_cell.redraw);
    let started = state.handle(
        &mouse(MouseEventKind::Drag(MouseButton::Left), 12, 10),
        &registry,
        now,
    );
    assert!(matches!(
        started.events.as_slice(),
        [PointerEvent::DragStart {
            target: Target::Transcript,
            ..
        }]
    ));
    let moved = state.handle(
        &mouse(MouseEventKind::Drag(MouseButton::Left), 13, 11),
        &registry,
        now,
    );
    assert!(matches!(
        moved.events.as_slice(),
        [PointerEvent::DragMove { .. }]
    ));
    let ended = state.handle(
        &mouse(MouseEventKind::Up(MouseButton::Left), 13, 11),
        &registry,
        now,
    );
    assert!(matches!(
        ended.events.first(),
        Some(PointerEvent::DragEnd { .. })
    ));
    assert!(!state.is_dragging());
}

#[test]
fn hover_enters_and_leaves_and_motion_inside_a_region_needs_no_frame() {
    let registry = registry();
    let mut state = PointerState::default();
    let now = Instant::now();
    let enter = state.handle(&mouse(MouseEventKind::Moved, 5, 3), &registry, now);
    assert_eq!(
        enter.events,
        vec![PointerEvent::Enter {
            target: Target::JumpToBottom
        }]
    );
    assert!(enter.redraw);
    let inside = state.handle(&mouse(MouseEventKind::Moved, 20, 3), &registry, now);
    assert!(inside.events.is_empty());
    assert!(!inside.redraw);
    // The transcript viewport does not accept hover: moving onto it leaves without entering anything.
    let leave = state.handle(&mouse(MouseEventKind::Moved, 5, 8), &registry, now);
    assert_eq!(
        leave.events,
        vec![PointerEvent::Leave {
            target: Target::JumpToBottom
        }]
    );
    let inert = state.handle(&mouse(MouseEventKind::Moved, 6, 9), &registry, now);
    assert!(!inert.redraw);
}

#[test]
fn scroll_goes_to_the_scrollable_region_under_the_pointer() {
    let registry = registry();
    let mut state = PointerState::default();
    let update = state.handle(
        &mouse(MouseEventKind::ScrollDown, 5, 3),
        &registry,
        Instant::now(),
    );
    assert_eq!(
        update.events,
        vec![PointerEvent::Scroll {
            target: Some(Target::Transcript),
            pos: Position { x: 5, y: 3 },
            dx: 0,
            dy: 1
        }]
    );
    // Node drops the horizontal wheel: without extras nothing is reported.
    let sideways = state.handle(
        &mouse(MouseEventKind::ScrollLeft, 5, 3),
        &registry,
        Instant::now(),
    );
    assert!(sideways.events.is_empty());
    state.options.extras = true;
    let sideways = state.handle(
        &mouse(MouseEventKind::ScrollLeft, 5, 3),
        &registry,
        Instant::now(),
    );
    assert!(matches!(
        sideways.events.as_slice(),
        [PointerEvent::Scroll {
            target: Some(Target::Transcript),
            dx: -1,
            dy: 0,
            ..
        }]
    ));
}

#[test]
fn the_wheel_outside_every_scroll_region_scrolls_the_transcript() {
    let mut registry = registry();
    // The editor below the transcript takes clicks, not the wheel.
    registry.add(Region::new(Rect::new(0, 21, 80, 2), Target::Editor));
    let mut state = PointerState::default();
    let now = Instant::now();
    for (x, y) in [(5, 22), (5, 30)] {
        let update = state.handle(&mouse(MouseEventKind::ScrollUp, x, y), &registry, now);
        assert_eq!(
            update.events,
            vec![PointerEvent::Scroll {
                target: Some(Target::Transcript),
                pos: Position { x, y },
                dx: 0,
                dy: -1
            }]
        );
    }
    // A modal's blocker absorbs it.
    registry.set_z(100);
    registry.blocker(Rect::new(0, 0, 80, 30), 4);
    let update = state.handle(&mouse(MouseEventKind::ScrollUp, 5, 22), &registry, now);
    assert!(matches!(
        update.events.as_slice(),
        [PointerEvent::Scroll {
            target: Some(Target::Blocker { layer: 4 }),
            ..
        }]
    ));
    // No transcript on screen (the banner shows): nothing to scroll.
    let mut bare = InteractionRegistry::default();
    bare.add(Region::new(Rect::new(0, 21, 80, 2), Target::Editor));
    let update = state.handle(&mouse(MouseEventKind::ScrollDown, 5, 22), &bare, now);
    assert!(matches!(
        update.events.as_slice(),
        [PointerEvent::Scroll { target: None, .. }]
    ));
}

#[test]
fn a_release_in_the_press_cell_clicks_the_pressed_target_even_when_content_moved() {
    let mut state = PointerState::default();
    let now = Instant::now();
    let before = registry();
    state.handle(
        &mouse(MouseEventKind::Down(MouseButton::Left), 5, 3),
        &before,
        now,
    );
    // Streaming output moved the pill down a row before the release: the click still lands on it.
    let mut after = InteractionRegistry::default();
    after.add(Region::scrollable(
        Rect::new(0, 0, 80, 20),
        Target::Transcript,
    ));
    after.add(Region::new(Rect::new(0, 4, 40, 1), Target::JumpToBottom));
    after.add(Region::new(
        Rect::new(0, 3, 40, 1),
        Target::ToggleCell(crate::store::CellId::Tool("t".to_string())),
    ));
    let up = state.handle(
        &mouse(MouseEventKind::Up(MouseButton::Left), 5, 3),
        &after,
        now,
    );
    assert_eq!(
        up.events,
        vec![PointerEvent::Click {
            target: Target::JumpToBottom,
            pos: Position { x: 5, y: 3 }
        }]
    );
    // A target that is no longer drawn gets nothing.
    state.handle(
        &mouse(MouseEventKind::Down(MouseButton::Left), 5, 3),
        &before,
        now,
    );
    let mut gone = InteractionRegistry::default();
    gone.add(Region::scrollable(
        Rect::new(0, 0, 80, 20),
        Target::Transcript,
    ));
    let up = state.handle(
        &mouse(MouseEventKind::Up(MouseButton::Left), 5, 3),
        &gone,
        now,
    );
    assert!(up.events.is_empty(), "{:?}", up.events);
    // A release in another cell with no motion reported between is no click either.
    state.handle(
        &mouse(MouseEventKind::Down(MouseButton::Left), 5, 3),
        &before,
        now,
    );
    let up = state.handle(
        &mouse(MouseEventKind::Up(MouseButton::Left), 6, 3),
        &before,
        now,
    );
    assert!(up.events.is_empty(), "{:?}", up.events);
}

#[test]
fn a_lost_release_ends_the_gesture_on_motion_or_the_next_press() {
    let mut registry = registry();
    let bar = Target::Scrollbar {
        owner: crate::ui::interact::ScrollOwner::Transcript,
    };
    registry.add(
        Region::new(Rect::new(79, 0, 1, 20), bar.clone())
            .accepts(Accepts::CLICK | Accepts::DRAG | Accepts::HOVER),
    );
    let mut state = PointerState::default();
    let now = Instant::now();
    // A selection drag on the transcript whose release never came: motion ends it without a DragEnd (no copy).
    state.handle(
        &mouse(MouseEventKind::Down(MouseButton::Left), 10, 10),
        &registry,
        now,
    );
    state.handle(
        &mouse(MouseEventKind::Drag(MouseButton::Left), 14, 10),
        &registry,
        now,
    );
    assert!(state.is_dragging());
    let moved = state.handle(&mouse(MouseEventKind::Moved, 15, 10), &registry, now);
    assert!(moved.stranded);
    assert!(moved.redraw);
    assert!(
        moved
            .events
            .iter()
            .all(|event| !matches!(event, PointerEvent::DragEnd { .. }))
    );
    assert!(!state.is_dragging());
    // The late release clicks nothing.
    let up = state.handle(
        &mouse(MouseEventKind::Up(MouseButton::Left), 15, 10),
        &registry,
        now,
    );
    assert!(up.events.is_empty());
    // A scrollbar drag cut short by a new press hears its end, then the new press starts fresh.
    state.handle(
        &mouse(MouseEventKind::Down(MouseButton::Left), 79, 2),
        &registry,
        now,
    );
    state.handle(
        &mouse(MouseEventKind::Drag(MouseButton::Left), 79, 6),
        &registry,
        now,
    );
    let press = state.handle(
        &mouse(MouseEventKind::Down(MouseButton::Left), 5, 3),
        &registry,
        now,
    );
    assert!(press.stranded);
    assert!(matches!(
        press.events.as_slice(),
        [PointerEvent::DragEnd { target, .. }] if *target == bar
    ));
    let up = state.handle(
        &mouse(MouseEventKind::Up(MouseButton::Left), 5, 3),
        &registry,
        now,
    );
    assert!(matches!(
        up.events.as_slice(),
        [PointerEvent::Click {
            target: Target::JumpToBottom,
            ..
        }]
    ));
}

#[test]
fn right_and_middle_buttons_report_only_when_the_host_enables_them() {
    let mut registry = registry();
    // A link registered the usual way (click and hover): a right click still finds it.
    let link = Target::Link {
        url: "https://example.com".to_string(),
    };
    registry.add(Region::new(Rect::new(0, 5, 20, 1), link.clone()));
    let mut state = PointerState::default();
    let now = Instant::now();
    let right = mouse(MouseEventKind::Down(MouseButton::Right), 3, 5);
    let middle = mouse(MouseEventKind::Down(MouseButton::Middle), 3, 5);
    assert!(state.handle(&right, &registry, now).events.is_empty());
    assert!(state.handle(&middle, &registry, now).events.is_empty());
    state.options.context_menus = true;
    assert_eq!(
        state.handle(&right, &registry, now).events,
        vec![PointerEvent::RightClick {
            target: link.clone(),
            pos: Position { x: 3, y: 5 }
        }]
    );
    assert!(state.handle(&middle, &registry, now).events.is_empty());
    state.options.extras = true;
    assert_eq!(
        state.handle(&middle, &registry, now).events,
        vec![PointerEvent::MiddleClick {
            target: link,
            pos: Position { x: 3, y: 5 }
        }]
    );
    // Plain transcript text answers a right click too (the transcript menu).
    let on_text = mouse(MouseEventKind::Down(MouseButton::Right), 50, 10);
    assert!(matches!(
        state.handle(&on_text, &registry, now).events.as_slice(),
        [PointerEvent::RightClick {
            target: Target::Transcript,
            ..
        }]
    ));
}

#[test]
fn options_follow_the_host_settings() {
    let mut settings = HostSettings::default();
    assert_eq!(
        PointerOptions::from_settings(&settings),
        PointerOptions {
            hover: HoverPolicy::Parity,
            context_menus: false,
            extras: false,
        },
        "without the host's `hover` only what Node paints"
    );
    settings.hover = true;
    assert_eq!(
        PointerOptions::from_settings(&settings).hover,
        HoverPolicy::All
    );
    settings.extras = true;
    let extras = PointerOptions::from_settings(&settings);
    assert!(extras.context_menus && extras.extras);
    settings.screen_reader = true;
    assert_eq!(
        PointerOptions::from_settings(&settings).hover,
        HoverPolicy::Off
    );
}

#[test]
fn hover_paints_every_row_of_the_target_and_only_under_its_policy() {
    let theme = crate::theme::Theme::default();
    let mut view = ViewState::new();
    let card = Target::ToggleCell(crate::store::CellId::Tool("t".to_string()));
    for y in [1, 2] {
        view.interact
            .add(Region::new(Rect::new(0, y, 10, 1), card.clone()).hover(HoverStyle::Underline));
    }
    view.pointer.handle(
        &mouse(MouseEventKind::Moved, 3, 1),
        &view.interact,
        Instant::now(),
    );
    let paint = |view: &ViewState| {
        let mut buf = Buffer::empty(Rect::new(0, 0, 12, 4));
        paint_hover(view, &mut buf, &theme);
        (0..4)
            .map(|y| buf[(0, y)].modifier.contains(Modifier::UNDERLINED))
            .collect::<Vec<_>>()
    };
    // Row hover (the host's `hover`): every row of the card lights up.
    view.pointer.options.hover = HoverPolicy::All;
    assert_eq!(paint(&view), vec![false, true, true, false]);
    // Parity (in a multiplexer): a card does not.
    view.pointer.options.hover = HoverPolicy::Parity;
    assert_eq!(paint(&view), vec![false, false, false, false]);
    view.pointer.options.hover = HoverPolicy::Off;
    assert_eq!(paint(&view), vec![false, false, false, false]);
}

/// Tooltips are new behaviour: the host's `extras` turns them on.
fn store() -> Store {
    let mut store = Store::new();
    store.session.meta.settings.extras = true;
    store
}

#[test]
fn a_click_on_another_cell_of_the_same_target_restarts_the_count() {
    let registry = registry();
    let mut state = PointerState::default();
    let start = Instant::now();
    click(&mut state, &registry, start);
    state.handle(
        &mouse(MouseEventKind::Down(MouseButton::Left), 9, 3),
        &registry,
        start,
    );
    let second = state
        .handle(
            &mouse(MouseEventKind::Up(MouseButton::Left), 9, 3),
            &registry,
            start + Duration::from_millis(100),
        )
        .events;
    assert!(matches!(second.as_slice(), [PointerEvent::Click { .. }]));
}

#[test]
fn a_press_that_wandered_back_to_its_cell_still_clicks() {
    let registry = registry();
    let mut state = PointerState::default();
    let now = Instant::now();
    state.handle(
        &mouse(MouseEventKind::Down(MouseButton::Left), 5, 3),
        &registry,
        now,
    );
    state.handle(
        &mouse(MouseEventKind::Drag(MouseButton::Left), 8, 3),
        &registry,
        now,
    );
    state.handle(
        &mouse(MouseEventKind::Drag(MouseButton::Left), 5, 3),
        &registry,
        now,
    );
    let up = state.handle(
        &mouse(MouseEventKind::Up(MouseButton::Left), 5, 3),
        &registry,
        now,
    );
    assert!(matches!(
        up.events.as_slice(),
        [PointerEvent::DragEnd { .. }, PointerEvent::Click { .. }, ..]
    ));
    // Released elsewhere: the drag ends and nothing clicks.
    state.handle(
        &mouse(MouseEventKind::Down(MouseButton::Left), 5, 3),
        &registry,
        now,
    );
    state.handle(
        &mouse(MouseEventKind::Drag(MouseButton::Left), 20, 3),
        &registry,
        now,
    );
    let away = state.handle(
        &mouse(MouseEventKind::Up(MouseButton::Left), 20, 3),
        &registry,
        now,
    );
    assert!(
        away.events
            .iter()
            .all(|event| !matches!(event, PointerEvent::Click { .. }))
    );
}

#[test]
fn a_drag_resets_the_click_history() {
    let registry = registry();
    let mut state = PointerState::default();
    let start = Instant::now();
    click(&mut state, &registry, start);
    state.handle(
        &mouse(MouseEventKind::Down(MouseButton::Left), 5, 3),
        &registry,
        start,
    );
    state.handle(
        &mouse(MouseEventKind::Drag(MouseButton::Left), 9, 3),
        &registry,
        start,
    );
    state.handle(
        &mouse(MouseEventKind::Up(MouseButton::Left), 9, 3),
        &registry,
        start,
    );
    let again = click(&mut state, &registry, start + Duration::from_millis(100));
    assert!(matches!(again.as_slice(), [PointerEvent::Click { .. }]));
}

#[test]
fn focus_loss_drops_press_hover_history_and_ends_a_scrollbar_drag() {
    let mut registry = InteractionRegistry::default();
    registry.add(
        Region::new(
            Rect::new(0, 0, 1, 10),
            Target::Scrollbar {
                owner: crate::ui::interact::ScrollOwner::Transcript,
            },
        )
        .accepts(Accepts::CLICK | Accepts::DRAG | Accepts::HOVER),
    );
    registry.add(Region::new(Rect::new(5, 0, 10, 1), Target::JumpToBottom));
    let mut state = PointerState::default();
    let now = Instant::now();
    state.handle(&mouse(MouseEventKind::Moved, 0, 2), &registry, now);
    state.handle(
        &mouse(MouseEventKind::Down(MouseButton::Left), 0, 2),
        &registry,
        now,
    );
    state.handle(
        &mouse(MouseEventKind::Drag(MouseButton::Left), 0, 5),
        &registry,
        now,
    );
    assert!(state.is_dragging());
    let events = state.focus_lost();
    assert!(matches!(
        events.as_slice(),
        [
            PointerEvent::DragEnd {
                target: Target::Scrollbar { .. },
                ..
            },
            PointerEvent::Leave { .. }
        ]
    ));
    assert!(!state.is_dragging());
    assert!(state.hovered.is_none());
    // The release that follows the lost focus clicks nothing.
    let up = state.handle(
        &mouse(MouseEventKind::Up(MouseButton::Left), 0, 5),
        &registry,
        now,
    );
    assert!(up.events.is_empty());
    // A click history from before the loss does not count toward a double.
    let reg = self::registry();
    click(&mut state, &reg, now);
    state.focus_lost();
    let after = click(&mut state, &reg, now + Duration::from_millis(50));
    assert!(matches!(after.as_slice(), [PointerEvent::Click { .. }]));
}

#[test]
fn mouse_modifiers_are_recorded() {
    let registry = registry();
    let mut state = PointerState::default();
    let event = MouseEvent {
        kind: MouseEventKind::ScrollDown,
        column: 1,
        row: 1,
        modifiers: KeyModifiers::ALT,
    };
    state.handle(&event, &registry, Instant::now());
    assert!(state.modifiers.contains(KeyModifiers::ALT));
}

#[test]
fn hover_policy_decides_what_paints() {
    let mut state = PointerState::default();
    let card = Target::ToggleCell(crate::store::CellId::Tool("t".to_string()));
    let bar = Target::Scrollbar {
        owner: crate::ui::interact::ScrollOwner::Transcript,
    };
    // Row hover: the card and the scrollbar react.
    state.options.hover = HoverPolicy::All;
    assert!(state.hover_paints(&card) && state.hover_paints(&bar));
    // Parity (in a multiplexer): the scrollbar reacts, a card does not.
    state.options.hover = HoverPolicy::Parity;
    assert!(!state.hover_paints(&card));
    assert!(state.hover_paints(&bar));
}

fn tooltip_view(width: u16, tip: &str, at: Position) -> (ViewState, Instant) {
    let mut view = ViewState::new();
    // Tooltips are new behaviour: they show only with extras.
    view.pointer.options.hover = HoverPolicy::All;
    view.pointer.options.extras = true;
    view.interact
        .add(Region::new(Rect::new(0, 0, width, 6), Target::JumpToBottom).tooltip(tip.to_string()));
    let now = Instant::now();
    view.pointer.handle(
        &mouse(MouseEventKind::Moved, at.x, at.y),
        &view.interact,
        now,
    );
    (view, now)
}

fn draw_tooltip(view: &mut ViewState, store: &Store, width: u16, at: Instant) -> Buffer {
    let theme = crate::theme::Theme::default();
    let ctx = Ctx::new(store, &theme, at, 0.0);
    let mut buf = Buffer::empty(Rect::new(0, 0, width, 6));
    paint_tooltip(&ctx, view, &mut buf, at);
    buf
}

fn rows(buf: &Buffer) -> Vec<String> {
    (0..buf.area.height)
        .map(|y| {
            (0..buf.area.width)
                .map(|x| buf[(x, y)].symbol().to_string())
                .collect::<String>()
                .trim_end()
                .to_string()
        })
        .collect()
}

#[test]
fn a_tooltip_waits_for_the_dwell_then_shows_wrapped_and_on_screen() {
    let store = store();
    let (mut view, start) = tooltip_view(
        30,
        "https://example.com/a/very/long/path 日本語",
        Position { x: 28, y: 3 },
    );
    // Too early: nothing drawn, a frame requested for the remainder.
    let early = draw_tooltip(&mut view, &store, 30, start + Duration::from_millis(100));
    assert!(rows(&early).iter().all(String::is_empty));
    assert!(view.next_frame.is_some());
    let shown = draw_tooltip(&mut view, &store, 30, start + TOOLTIP_DWELL);
    let text = rows(&shown);
    assert!(text.iter().any(|row| row.contains("example.com")));
    for (y, row) in text.iter().enumerate() {
        assert!(
            crate::text::str_width(row) <= 30,
            "row {y} exceeds the screen: {row:?}"
        );
    }
    // Above the pointer row, which is row 3.
    assert!(text[..3].iter().any(|row| !row.is_empty()));
    assert!(text[3..].iter().all(String::is_empty));
}

#[test]
fn a_press_hides_the_tooltip_until_the_pointer_moves_to_another_region() {
    let store = store();
    let (mut view, start) = tooltip_view(30, "tip", Position { x: 2, y: 0 });
    let later = start + TOOLTIP_DWELL;
    let mut buf = draw_tooltip(&mut view, &store, 30, later);
    assert!(
        rows(&buf).iter().any(|row| row.contains("tip")),
        "{:?}",
        rows(&buf)
    );
    view.pointer.handle(
        &mouse(MouseEventKind::Down(MouseButton::Left), 2, 0),
        &view.interact,
        later,
    );
    buf = draw_tooltip(&mut view, &store, 30, later);
    assert!(rows(&buf).iter().all(String::is_empty));
    // Below the first row there is room only below: a tooltip on row 0 draws under the pointer.
    let (mut top, start) = tooltip_view(30, "tip", Position { x: 2, y: 0 });
    let buf = draw_tooltip(&mut top, &store, 30, start + TOOLTIP_DWELL);
    assert!(rows(&buf)[1].contains("tip"));
}

#[test]
fn the_parity_policy_shows_no_tooltips() {
    let store = store();
    let (mut view, start) = tooltip_view(30, "tip", Position { x: 2, y: 2 });
    view.pointer.options.hover = HoverPolicy::Parity;
    let buf = draw_tooltip(&mut view, &store, 30, start + TOOLTIP_DWELL);
    assert!(rows(&buf).iter().all(String::is_empty));
}

fn menu_view(store: &Store, target: Target, at: Position) -> ViewState {
    let mut view = ViewState::new();
    view.pointer.options.context_menus = true;
    let event = PointerEvent::RightClick { target, pos: at };
    view.pointer.menu_pointer(&event, store);
    view
}

fn draw_menu(view: &mut ViewState, store: &Store, width: u16, height: u16) -> Buffer {
    let theme = crate::theme::Theme::default();
    let ctx = Ctx::new(store, &theme, Instant::now(), 0.0);
    let mut buf = Buffer::empty(Rect::new(0, 0, width, height));
    view.interact.clear();
    paint_menu(&ctx, view, &mut buf);
    buf
}

#[test]
fn menus_are_off_until_the_host_enables_them() {
    let store = store();
    let mut view = ViewState::new();
    let event = PointerEvent::RightClick {
        target: Target::Link {
            url: "https://example.com".to_string(),
        },
        pos: Position { x: 3, y: 3 },
    };
    assert_eq!(view.pointer.menu_pointer(&event, &store), None);
    assert!(view.pointer.menu.is_none());
    view.pointer.options.context_menus = true;
    assert_eq!(view.pointer.menu_pointer(&event, &store), Some(Vec::new()));
    assert!(view.pointer.menu.is_some());
    // A target with nothing to offer opens nothing.
    view.pointer.menu = None;
    let nothing = PointerEvent::RightClick {
        target: Target::JumpToBottom,
        pos: Position { x: 1, y: 1 },
    };
    assert_eq!(view.pointer.menu_pointer(&nothing, &store), None);
}

#[test]
fn a_link_menu_draws_in_bounds_and_its_rows_act() {
    let store = store();
    let url = "https://example.com/日本語".to_string();
    for width in [20u16, 40, 100] {
        let mut view = menu_view(
            &store,
            Target::Link { url: url.clone() },
            Position { x: width - 2, y: 4 },
        );
        let buf = draw_menu(&mut view, &store, width, 8);
        let text = rows(&buf);
        assert!(text.iter().any(|row| row.contains("Open link")), "{text:?}");
        assert!(text.iter().any(|row| row.contains("Copy link")));
        for row in &text {
            assert!(crate::text::str_width(row) <= usize::from(width));
        }
    }
    let mut view = menu_view(
        &store,
        Target::Link { url: url.clone() },
        Position { x: 2, y: 2 },
    );
    let buf = draw_menu(&mut view, &store, 60, 10);
    let row = view
        .interact
        .by_target(&Target::MenuItem(1))
        .map(|region| region.rect);
    assert!(row.is_some());
    let at = row.map_or(Position::default(), |rect| Position {
        x: rect.x,
        y: rect.y,
    });
    let _ = buf;
    // The blocker swallows a click elsewhere and closes the menu.
    let outside = view.pointer.menu_pointer(
        &PointerEvent::Click {
            target: Target::Blocker { layer: MENU_LAYER },
            pos: Position { x: 50, y: 9 },
        },
        &store,
    );
    assert_eq!(outside, Some(Vec::new()));
    assert!(view.pointer.menu.is_none());
    // A click on a row runs it and closes.
    let mut view = menu_view(
        &store,
        Target::Link { url: url.clone() },
        Position { x: 2, y: 2 },
    );
    draw_menu(&mut view, &store, 60, 10);
    let actions = view.pointer.menu_pointer(
        &PointerEvent::Click {
            target: Target::MenuItem(1),
            pos: at,
        },
        &store,
    );
    assert_eq!(actions, Some(vec![Action::Copy(url)]));
    assert!(view.pointer.menu.is_none());
}

#[test]
fn a_narrow_menu_drops_its_keys_before_cutting_one() {
    let store = store();
    let keys = ["ctrl+shift+f", "ctrl+x", "ctrl+o", "ctrl+t"];
    for width in [14u16, 24, 60] {
        let mut view = menu_view(&store, Target::Transcript, Position { x: 0, y: 0 });
        let buf = draw_menu(&mut view, &store, width, 8);
        let text = rows(&buf);
        assert!(text.iter().any(|row| row.contains("Se")), "{text:?}");
        for row in &text {
            assert!(crate::text::str_width(row) <= usize::from(width), "{row:?}");
            let inner = row.trim_end().trim_end_matches('│').trim_end();
            if row.contains("ctrl") {
                assert!(
                    keys.iter().any(|key| inner.ends_with(key)),
                    "a cut key at width {width}: {row:?}"
                );
            }
        }
        let shown = text.iter().filter(|row| row.contains("ctrl")).count();
        match width {
            14 => assert_eq!(shown, 0, "{text:?}"),
            _ => assert_eq!(shown, 4, "{text:?}"),
        }
    }
}

#[test]
fn menu_keys_move_confirm_and_cancel() {
    let store = store();
    let mut view = menu_view(&store, Target::Transcript, Position { x: 4, y: 2 });
    let press = |code: KeyCode| KeyEvent::new(code, KeyModifiers::NONE);
    assert_eq!(
        view.pointer.menu_key(&press(KeyCode::Down), &store),
        Some(Vec::new())
    );
    assert_eq!(
        view.pointer.menu.as_ref().map(|menu| menu.selected),
        Some(1)
    );
    view.pointer.menu_key(&press(KeyCode::End), &store);
    let last = view.pointer.menu.as_ref().map(|menu| menu.items.len() - 1);
    assert_eq!(view.pointer.menu.as_ref().map(|menu| menu.selected), last);
    view.pointer.menu_key(&press(KeyCode::Home), &store);
    let confirmed = view.pointer.menu_key(&press(KeyCode::Enter), &store);
    assert_eq!(
        confirmed,
        Some(vec![Action::Transcript(TranscriptAction::OpenSearch)])
    );
    assert!(view.pointer.menu.is_none());
    assert_eq!(view.pointer.menu_key(&press(KeyCode::Enter), &store), None);
    // Escape closes and swallows the key; other keys are absorbed while open.
    let mut view = menu_view(&store, Target::Transcript, Position { x: 4, y: 2 });
    assert_eq!(
        view.pointer.menu_key(&press(KeyCode::Char('x')), &store),
        Some(Vec::new())
    );
    assert!(view.pointer.menu.is_some());
    assert_eq!(
        view.pointer.menu_key(&press(KeyCode::Esc), &store),
        Some(Vec::new())
    );
    assert!(view.pointer.menu.is_none());
}

#[test]
fn the_menu_registers_a_blocker_over_the_screen_and_rows_above_it() {
    let store = store();
    let mut view = menu_view(&store, Target::Transcript, Position { x: 4, y: 2 });
    draw_menu(&mut view, &store, 60, 12);
    let below = view
        .interact
        .find(Position { x: 59, y: 11 }, Accepts::CLICK);
    assert!(matches!(
        below.map(|region| &region.target),
        Some(Target::Blocker { layer }) if *layer == MENU_LAYER
    ));
    let row = view
        .interact
        .by_target(&Target::MenuItem(0))
        .map(|r| r.rect);
    let Some(row) = row else {
        return;
    };
    let hit = view.interact.find(
        Position {
            x: row.x + 1,
            y: row.y,
        },
        Accepts::CLICK,
    );
    assert_eq!(hit.map(|region| &region.target), Some(&Target::MenuItem(0)));
}
