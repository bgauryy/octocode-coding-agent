//! A temporary row above the input. Only a painted offer can own keys. Check the
//! tallest preview before offering anything so cycling never clips a prompt.

use octocode_core_contracts::next_steps::NextStep;
use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use ratatui::text::{Line, Span};

use super::ViewState;
use super::component::{Ctx, KeyOutcome};
use super::design::{Emphasis, Stress as _};
use super::transcript::scroll::Jump;
use crate::keymap::{KeyContext, cmd};
use crate::store::next_steps::{Choice, offer};
use crate::store::{Action, Store};
use crate::text::{WrapOptions, line_width, str_width, truncate, wrap_plain};
use crate::theme::{Token, glyphs};

#[derive(Default)]
pub(super) struct View {
    visible: Option<String>,
    painted: Option<usize>,
    retired: Option<String>,
    accepted_space: bool,
}

impl ViewState {
    /// Drawing may discover there isn't enough room, or a competing layer
    /// now owns input. Retire the offer in the store before the next batch.
    pub(crate) fn take_retired_next_steps(&mut self) -> Option<Action> {
        self.next_steps
            .retired
            .take()
            .map(|submit_id| Action::NextStep {
                submit_id,
                choice: Choice::Dismiss,
            })
    }

    /// Don't take keys based on the old layout while a resize is pending.
    pub(crate) fn invalidate_next_steps_layout(&mut self) {
        self.next_steps.visible = None;
    }
}

fn owns_input(view: &ViewState) -> bool {
    let transcript = &view.transcript;
    view.pointer.menu.is_none()
        && !view.popup.is_open()
        && !view.layers.has_modal()
        && !transcript.search.open
        && transcript.selection.is_empty()
        && transcript.scroll.pending == 0
        && match transcript.scroll.jump {
            Some(Jump::Bottom) => true,
            None => transcript.scroll.follow,
            _ => false,
        }
}

// If a required key was rebound, don't advertise a shortcut we can't honor.
fn keys_available(store: &Store) -> bool {
    use KeyContext::{Editor, Global};
    let binding = |context, code| {
        store
            .keymap
            .command(context, &KeyEvent::new(code, KeyModifiers::NONE))
    };
    binding(Editor, KeyCode::Left) == Some(cmd::CURSOR_LEFT)
        && binding(Editor, KeyCode::Right) == Some(cmd::CURSOR_RIGHT)
        && binding(Global, KeyCode::Esc) == Some(cmd::INTERRUPT)
        && binding(Editor, KeyCode::Char(' ')).is_none()
        && [KeyCode::Left, KeyCode::Right, KeyCode::Char(' ')]
            .into_iter()
            .all(|code| binding(Global, code).is_none())
}

pub(super) fn rows(
    ctx: &Ctx<'_>,
    view: &mut ViewState,
    width: u16,
    available: u16,
) -> Vec<Line<'static>> {
    view.next_steps.visible = None;
    let Some((frame, selected)) = offer(ctx.store) else {
        view.next_steps.retired = None;
        return Vec::new();
    };
    if view.next_steps.retired.as_ref() == Some(&frame.submit_id) {
        return Vec::new();
    }
    let rows = if owns_input(view) && keys_available(ctx.store) {
        layout(ctx, &frame.steps, selected, width, available)
    } else {
        None
    };
    if let Some(rows) = rows {
        view.next_steps.visible = Some(frame.submit_id.clone());
        view.next_steps.painted = selected;
        rows
    } else {
        // Scrolling away, opening a competing view or shrinking the screen
        // releases the keys for good, even if this window grows again.
        view.next_steps.retired = Some(frame.submit_id.clone());
        Vec::new()
    }
}

fn layout(
    ctx: &Ctx<'_>,
    steps: &[NextStep; 3],
    selected: Option<usize>,
    width: u16,
    available: u16,
) -> Option<Vec<Line<'static>>> {
    let glyphs = glyphs::set();
    let choose = format!(
        " {} {} Choose   Space Use draft   Esc Dismiss",
        glyphs.arrow_left, glyphs.arrow_right
    );
    let room = usize::from(width);
    if available < 4 || str_width(&choose) > room {
        return None;
    }
    let accent = ctx.theme.style(Token::Accent).emphasize(Emphasis::Strong);
    let muted = ctx.theme.style(Token::Muted);
    let text = ctx.theme.style(Token::Text);
    let mut rows = Vec::new();
    for (i, step) in steps.iter().enumerate() {
        let mut preview = Vec::new();
        for (prefix, value, style) in [
            (format!(" Next {}/3  ", i + 1), &step.label, accent),
            (" Why       ".to_string(), &step.reason, muted),
            (" Prompt    ".to_string(), &step.prompt, text),
        ] {
            let indent = Span::raw(" ".repeat(str_width(&prefix)));
            preview.extend(wrap_plain(
                value,
                style,
                width,
                &WrapOptions::with(vec![Span::styled(prefix, accent)], vec![indent]),
            ));
        }
        if preview.len() + 1 > usize::from(available) {
            return None;
        }
        if selected == Some(i) {
            rows = preview;
            rows.push(Line::from(Span::styled(choose.clone(), muted)));
        }
    }
    if selected.is_some() {
        return Some(rows);
    }

    let mut hint = format!("   {} Preview   Esc Dismiss", glyphs.arrow_right);
    let prefix = " Next  ";
    let mut labels = steps.each_ref().map(|step| step.label.as_str()).join("   ");
    let mut line = vec![Span::styled(prefix, accent)];
    let fixed = str_width(prefix) + str_width(&hint);
    if fixed + str_width(&labels) > room {
        hint = format!("  {} Preview", glyphs.arrow_right);
        let budget = room.saturating_sub(str_width(prefix) + str_width(&hint) + 4);
        labels = format!("{}  +2", truncate(&steps[0].label, budget));
    }
    line.push(Span::styled(labels, text));
    line.push(Span::styled(hint, muted));
    let line = Line::from(line);
    (line_width(&line) <= room).then_some(vec![line])
}

/// Called after dialogs, completion, transcript and the editor's jump mode.
pub(super) fn handle_key(
    view: &mut ViewState,
    key: &KeyEvent,
    store: &Store,
) -> Option<KeyOutcome> {
    if key.kind == KeyEventKind::Repeat
        && view.next_steps.accepted_space
        && key.code == KeyCode::Char(' ')
    {
        return Some(KeyOutcome::consumed());
    }
    view.next_steps.accepted_space = false;
    let (frame, selected) = offer(store)?;
    if !key.modifiers.is_empty()
        || !owns_input(view)
        || view.next_steps.visible.as_ref() != Some(&frame.submit_id)
        || !keys_available(store)
    {
        return None;
    }
    let choice = match key.code {
        KeyCode::Right => Choice::Select(selected.map_or(0, |i| (i + 1) % 3)),
        KeyCode::Left => Choice::Select(selected.map_or(2, |i| (i + 2) % 3)),
        KeyCode::Esc => Choice::Dismiss,
        KeyCode::Enter if selected.is_some() && store.keymap.is(cmd::SUBMIT, key) => {
            return Some(KeyOutcome::consumed());
        }
        KeyCode::Char(' ') => {
            let index = selected?;
            // Arrows and Space can arrive in one batch. Only accept a prompt
            // that was actually visible at the time of the keypress.
            if key.kind != KeyEventKind::Press || view.next_steps.painted != selected {
                return Some(KeyOutcome::consumed());
            }
            view.next_steps.accepted_space = true;
            Choice::Accept(index)
        }
        _ => return None,
    };
    Some(KeyOutcome::action(Action::NextStep {
        submit_id: frame.submit_id.clone(),
        choice,
    }))
}
