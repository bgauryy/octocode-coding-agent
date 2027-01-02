//! Keys, paste, pointer and drag handling.

use super::*;

// ---------------------------------------------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------------------------------------------

/// Transcript keys: search typing and navigation while the box is open, else scrolling, jumps, search and copy.
pub fn handle_key(view: &mut ViewState, key: &KeyEvent, store: &Store) -> KeyOutcome {
    let command = store.keymap.command(KeyContext::Transcript, key);
    let st = &mut view.transcript;
    if st.search.open {
        match command {
            Some(cmd::SEARCH_CLOSE | cmd::SEARCH) => {
                st.search.close();
                return KeyOutcome::consumed();
            }
            Some(cmd::SEARCH_NEXT) => {
                st.search.navigate(1);
                return KeyOutcome::consumed();
            }
            Some(cmd::SEARCH_PREVIOUS) => {
                st.search.navigate(-1);
                return KeyOutcome::consumed();
            }
            _ => {}
        }
        // Viewport keys act before the query input (`handleViewportKeys` runs before the focused input):
        // ctrl+home still jumps to the top while the box is open.
        if !command.is_some_and(is_viewport_command) && st.search.edit(key) {
            return KeyOutcome::consumed();
        }
    }
    // Escape drops a visible selection, not while the button is still down. With work to stop the key goes on to the
    // app too: a selection never costs an interrupt its first press.
    if key.code == KeyCode::Esc
        && key.modifiers.is_empty()
        && !st.selection.dragging
        && !st.selection.is_empty()
    {
        st.selection.clear();
        return if crate::ui::editor::can_interrupt(store) {
            KeyOutcome::Pass
        } else {
            KeyOutcome::consumed()
        };
    }
    let Some(command) = command else {
        return KeyOutcome::Pass;
    };
    let page = st.page(store);
    let half = page_half(st);
    let mut queued = st.take_pending_actions();
    let actions = match command {
        cmd::PAGE_UP => st.scroll_request(-page, store),
        cmd::PAGE_DOWN => st.scroll_request(page, store),
        cmd::HALF_PAGE_UP => st.scroll_request(-half, store),
        cmd::HALF_PAGE_DOWN => st.scroll_request(half, store),
        cmd::LINE_UP => st.scroll_request(-1, store),
        cmd::LINE_DOWN => st.scroll_request(1, store),
        cmd::TOP => {
            st.scroll.jump_to_top();
            st.scrollbar_poke = true;
            st.earlier(store)
        }
        cmd::BOTTOM => {
            st.scroll_to_bottom();
            Vec::new()
        }
        cmd::PREVIOUS_PROMPT => {
            st.scroll.jump_to(Jump::PreviousPrompt);
            st.scrollbar_poke = true;
            Vec::new()
        }
        cmd::NEXT_PROMPT => {
            st.scroll.jump_to(Jump::NextPrompt);
            st.scrollbar_poke = true;
            Vec::new()
        }
        cmd::SEARCH => {
            st.search.open();
            Vec::new()
        }
        // With copy-on-select the selection is already copied, so plain Ctrl+C keeps its interrupt meaning;
        // any non-Ctrl+C binding for `cmd::COPY` (e.g. Ctrl+Shift+C / Super+C) still explicitly copies.
        cmd::COPY
            if !st.selection.is_empty()
                && (!store.session.meta.settings.copy_on_select
                    || !(key.code == KeyCode::Char('c')
                        && key.modifiers == KeyModifiers::CONTROL)) =>
        {
            st.copy_action(store)
        }
        cmd::LOAD_EARLIER if store.transcript.has_more_before => earlier_request(store),
        // `loadEarlierFromKey` with nothing before the first cell.
        cmd::LOAD_EARLIER => vec![Action::Transcript(TranscriptAction::Flash {
            text: "No earlier messages to load".to_string(),
            ttl: crate::theme::glyphs::TOAST_CONFIRM,
        })],
        _ => return KeyOutcome::Pass,
    };
    queued.extend(actions);
    KeyOutcome::Consumed(queued)
}

/// Commands that move the viewport: they win over the search box's input keys.
fn is_viewport_command(command: &str) -> bool {
    matches!(
        command,
        cmd::PAGE_UP
            | cmd::PAGE_DOWN
            | cmd::HALF_PAGE_UP
            | cmd::HALF_PAGE_DOWN
            | cmd::LINE_UP
            | cmd::LINE_DOWN
            | cmd::PREVIOUS_PROMPT
            | cmd::NEXT_PROMPT
            | cmd::TOP
            | cmd::BOTTOM
            | cmd::LOAD_EARLIER
    )
}

fn page_half(state: &TranscriptState) -> i64 {
    (i64::from(state.viewport.height) / 2).max(1)
}

/// A bracketed paste while the search box is open goes into its query.
pub fn handle_paste(view: &mut ViewState, text: &str) -> Vec<Action> {
    let first_line = text.lines().next().unwrap_or("");
    view.transcript.search.insert(first_line);
    Vec::new()
}

/// Targets whose rows are transcript text (a drag over them selects).
fn is_transcript_target(target: &Target) -> bool {
    matches!(
        target,
        Target::Transcript
            | Target::ToggleCell(_)
            | Target::ThinkingToggle(..)
            | Target::BatchToggle(_)
            | Target::CopyCode(_)
            | Target::Link { .. }
            | Target::Path { .. }
    )
}

/// Pointer events the transcript owns: wheel, jump pill, scrollbar, search box, selection. `None` leaves the event
/// to the other routes (a click on a card's toggle, a link).
pub fn handle_pointer(
    view: &mut ViewState,
    event: &PointerEvent,
    store: &Store,
) -> Option<Vec<Action>> {
    if let Some(on_text) = hidden_scrollbar_as_text(&view.transcript, event) {
        return handle_pointer(view, &on_text, store);
    }
    // Alt multiplies the wheel by five, Shift extends a selection: the modifiers of the latest mouse event.
    let alt = view.pointer.modifiers.contains(KeyModifiers::ALT);
    let shift = view.pointer.modifiers.contains(KeyModifiers::SHIFT);
    match event {
        PointerEvent::Scroll {
            target: Some(Target::Transcript),
            dy,
            ..
        } => {
            let st = &mut view.transcript;
            if *dy == 0 {
                // Horizontal wheel does nothing in the transcript.
                return Some(Vec::new());
            }
            st.configure_wheel(store);
            let direction: i8 = if *dy < 0 { -1 } else { 1 };
            let ms = st.millis(store.now);
            let multiplier = if alt { scroll::ALT_WHEEL_MULTIPLIER } else { 1 };
            let lines = st.wheel.next_scaled(direction, ms, multiplier);
            Some(st.scroll_request(i64::from(direction) * lines, store))
        }
        PointerEvent::Click {
            target: Target::JumpToBottom,
            ..
        } => {
            view.transcript.scroll_to_bottom();
            Some(Vec::new())
        }
        PointerEvent::Click {
            target: Target::Scrollbar { .. },
            pos,
        } => {
            let st = &mut view.transcript;
            if let Some(geometry) = st.scrollbar
                && !geometry.on_thumb(pos.y)
            {
                let direction = if pos.y < geometry.thumb_top { -1 } else { 1 };
                let step = (i64::from(geometry.track_height) - scroll::PAGE_OVERLAP).max(1);
                return Some(st.scroll_request(direction * step, store));
            }
            Some(Vec::new())
        }
        PointerEvent::DragStart {
            target: Target::Scrollbar { .. },
            origin,
            pos,
        } => {
            let st = &mut view.transcript;
            let Some(geometry) = st.scrollbar else {
                return Some(Vec::new());
            };
            if geometry.on_thumb(origin.y) {
                let grab = origin.y - geometry.thumb_top;
                st.scrollbar_grab = Some(grab);
                st.scroll
                    .jump_to(Jump::Fraction(geometry.fraction_at(pos.y, grab)));
                st.scrollbar_poke = true;
                st.selection.clear();
            }
            Some(Vec::new())
        }
        PointerEvent::DragMove {
            target: Target::Scrollbar { .. },
            pos,
            ..
        } => {
            let st = &mut view.transcript;
            if let (Some(grab), Some(geometry)) = (st.scrollbar_grab, st.scrollbar) {
                st.scroll
                    .jump_to(Jump::Fraction(geometry.fraction_at(pos.y, grab)));
                st.scrollbar_poke = true;
            }
            Some(Vec::new())
        }
        PointerEvent::DragEnd {
            target: Target::Scrollbar { .. },
            ..
        } => {
            view.transcript.scrollbar_grab = None;
            Some(Vec::new())
        }
        PointerEvent::Click {
            target: Target::Custom { owner, id },
            ..
        } if *owner == CUSTOM_OWNER => {
            let search = &mut view.transcript.search;
            match *id {
                CUSTOM_SEARCH_PREVIOUS => search.navigate(-1),
                CUSTOM_SEARCH_NEXT => search.navigate(1),
                _ => {}
            }
            Some(Vec::new())
        }
        PointerEvent::Click { target, pos }
            if is_transcript_target(target)
                && shift
                && view.transcript.selection.anchor.is_some() =>
        {
            let st = &mut view.transcript;
            if let Some(head) = st.point_at(*pos, true) {
                st.selection.dragging = true;
                st.selection.extend(head);
                st.selection.finish();
            }
            Some(st.copy_on_select(store))
        }
        PointerEvent::Click { target, .. } if is_transcript_target(target) => {
            // A click on text clears the selection; a toggle or link still acts (the other routes).
            view.transcript.selection.clear();
            matches!(target, Target::Transcript).then(Vec::new)
        }
        PointerEvent::DoubleClick { target, pos } if is_transcript_target(target) => {
            Some(select_unit(view, store, *pos, Granularity::Word))
        }
        PointerEvent::TripleClick { target, pos } if is_transcript_target(target) => {
            Some(select_unit(view, store, *pos, Granularity::Line))
        }
        PointerEvent::DragStart {
            target,
            origin,
            pos,
        } if is_transcript_target(target) && view.transcript.contains(*origin) => {
            let st = &mut view.transcript;
            let start = st.point_at(*origin, true)?;
            st.selection.start(start);
            if let Some(head) = st.point_at(*pos, true) {
                st.selection.extend(head);
            }
            st.drag_pos = Some(*pos);
            update_auto_scroll(st, *pos);
            Some(Vec::new())
        }
        PointerEvent::DragMove { target, pos, .. }
            if is_transcript_target(target) && view.transcript.selection.dragging =>
        {
            let st = &mut view.transcript;
            if let Some(head) = st.point_at(*pos, true) {
                st.selection.extend(head);
            }
            st.drag_pos = Some(*pos);
            update_auto_scroll(st, *pos);
            Some(Vec::new())
        }
        PointerEvent::DragEnd { target, pos, .. }
            if is_transcript_target(target) && view.transcript.selection.dragging =>
        {
            let st = &mut view.transcript;
            if let Some(head) = st.point_at(*pos, true) {
                st.selection.extend(head);
            }
            st.selection.finish();
            st.auto_scroll.stop();
            st.drag_pos = None;
            Some(st.copy_on_select(store))
        }
        _ => None,
    }
}

/// A press on the column of a hidden scrollbar is a press on the text under it (a hidden auto
/// scrollbar answers only to hover), and so is the rest of a selection drag that began there.
fn hidden_scrollbar_as_text(st: &TranscriptState, event: &PointerEvent) -> Option<PointerEvent> {
    let Some(Target::Scrollbar {
        owner: ScrollOwner::Transcript,
    }) = event.target()
    else {
        return None;
    };
    if st.scrollbar_grab.is_some() {
        return None;
    }
    let target = Target::Transcript;
    match *event {
        PointerEvent::Click { pos, .. } if !st.scrollbar_visible => {
            Some(PointerEvent::Click { target, pos })
        }
        PointerEvent::DoubleClick { pos, .. } if !st.scrollbar_visible => {
            Some(PointerEvent::DoubleClick { target, pos })
        }
        PointerEvent::TripleClick { pos, .. } if !st.scrollbar_visible => {
            Some(PointerEvent::TripleClick { target, pos })
        }
        PointerEvent::DragStart { origin, pos, .. } if !st.scrollbar_visible => {
            Some(PointerEvent::DragStart {
                target,
                origin,
                pos,
            })
        }
        PointerEvent::DragMove { origin, pos, .. } if st.selection.dragging => {
            Some(PointerEvent::DragMove {
                target,
                origin,
                pos,
            })
        }
        PointerEvent::DragEnd { origin, pos, .. } if st.selection.dragging => {
            Some(PointerEvent::DragEnd {
                target,
                origin,
                pos,
            })
        }
        _ => None,
    }
}

fn update_auto_scroll(st: &mut TranscriptState, pos: Position) {
    let top = st.viewport.y;
    let bottom = st.viewport.bottom().saturating_sub(1);
    st.auto_scroll.update(pos, top, bottom);
}

/// Double click selects the word under the pointer, triple click its row.
pub(super) fn select_unit(
    view: &mut ViewState,
    store: &Store,
    pos: Position,
    unit: Granularity,
) -> Vec<Action> {
    let st = &mut view.transcript;
    let Some(point) = st.point_at(pos, false) else {
        return Vec::new();
    };
    let Some(rows) = st.rows_of(&point.cell) else {
        return Vec::new();
    };
    let Some(text) = rows.text.get(point.row) else {
        return Vec::new();
    };
    let range = match unit {
        Granularity::Word => selection::word_at(text, point.col),
        Granularity::Line => {
            let width = u16::try_from(str_width(text)).unwrap_or(0);
            (width > 0).then_some((0, width))
        }
        Granularity::Char => None,
    };
    let Some((start, end)) = range else {
        return Vec::new();
    };
    st.selection
        .select_unit(&point.cell, point.row, start, end, unit);
    st.copy_on_select(store)
}

/// Extends an active selection to the last pointer position after the view scrolled under it.
pub fn follow_drag(view: &mut ViewState) {
    let st = &mut view.transcript;
    if !st.selection.dragging {
        return;
    }
    if let Some(pos) = st.drag_pos
        && let Some(head) = st.point_at(pos, true)
    {
        st.selection.extend(head);
    }
}

/// Terminal focus left: drops a drag in progress, held-back wheel lines and the drag auto-scroll. The
/// input router calls it on `FocusLost`.
pub fn focus_lost(view: &mut ViewState) {
    let st = &mut view.transcript;
    st.wheel.clear_pending();
    st.auto_scroll.stop();
    st.scrollbar_grab = None;
    st.drag_pos = None;
    if st.selection.dragging {
        st.selection.clear();
    }
}

/// Drag on the transcript: selection (kept for the route in `layers.rs`; `handle_pointer` takes these first).
pub fn handle_drag(view: &mut ViewState, event: &PointerEvent, store: &Store) -> Vec<Action> {
    handle_pointer(view, event, store).unwrap_or_default()
}
