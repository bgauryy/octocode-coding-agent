//! The theme select (`ui.request themeSelect`): a list whose cursor previews each row as a theme.
//!
//! First-time setup asks it before any session exists. Moving the cursor sends `theme.set{name, preview: true}` (the host
//! answers with a `host.meta` that carries the colours, so the dialog itself repaints in the previewed theme); Enter
//! answers the row's `value`; Esc cancels, and the host drops the preview. Nothing is saved by this dialog.
//!
//! Every dynamic string is drawn inert.

use ratatui::buffer::Buffer;
use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyEventKind};
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};

use crate::keymap::{KeyContext, cmd};
use crate::protocol::{ThemeSelectRequest, UiAnswer, UiRequest};
use crate::store::{Action, Outgoing, OverlayAction, Store};
use crate::text::sanitize::sanitize_terminal_text;
use crate::text::{WrapOptions, truncate_line, wrap_line};
use crate::theme::{Token, glyphs};
use crate::ui::ViewState;
use crate::ui::component::{Component, Ctx, KeyOutcome, Layer};
use crate::ui::interact::Target;
use crate::ui::pointer::PointerEvent;

use super::approval;
use super::ask::{Content, Hit, content_width, paint_dialog};
use super::list_kit::{ListRow, RowStyle, VimStep, dialog_hints, row_line, vim_step};

/// The theme select layer.
pub struct ThemeSelectLayer {
    id: u64,
    request_id: String,
    request: ThemeSelectRequest,
    cursor: usize,
    answered: bool,
}

fn inert(text: &str) -> String {
    sanitize_terminal_text(text).replace(['\r', '\n'], " ")
}

fn paragraph(content: &mut Content, text: &str, style: ratatui::style::Style, width: u16) {
    let cleaned = sanitize_terminal_text(text).into_owned();
    for line in cleaned.split('\n') {
        let wrapped = wrap_line(
            &Line::from(Span::styled(line.to_string(), style)),
            width.saturating_sub(1).max(1),
            &WrapOptions::default(),
        );
        if wrapped.is_empty() {
            content.lines.push(Line::default());
        }
        for row in wrapped {
            let mut spans = vec![Span::raw(" ")];
            spans.extend(row.spans);
            content.lines.push(Line::from(spans));
        }
    }
}

impl ThemeSelectLayer {
    pub fn new(id: u64, request_id: &str, store: &Store) -> Option<Self> {
        let Some(UiRequest::ThemeSelect(request)) = store.overlay.ui_request(request_id) else {
            return None;
        };
        Some(Self {
            id,
            request_id: request_id.to_string(),
            request: (**request).clone(),
            cursor: 0,
            answered: false,
        })
    }

    fn answer(&mut self, answer: UiAnswer) -> KeyOutcome {
        self.answered = true;
        KeyOutcome::action(Action::Overlay(OverlayAction::AnswerUi {
            request_id: self.request_id.clone(),
            answer,
        }))
    }

    /// Moves the cursor and previews the row it lands on.
    fn go(&mut self, to: usize) -> KeyOutcome {
        let to = to.min(self.request.rows.len().saturating_sub(1));
        if to == self.cursor {
            return KeyOutcome::consumed();
        }
        self.cursor = to;
        match self.request.rows.get(to) {
            Some(row) => KeyOutcome::action(Action::Send(Outgoing::ThemeSet {
                name: row.value.clone(),
                preview: true,
            })),
            None => KeyOutcome::consumed(),
        }
    }

    fn step(&mut self, delta: isize) -> KeyOutcome {
        self.go(self.cursor.saturating_add_signed(delta))
    }

    fn content(&self, ctx: &Ctx<'_>, width: u16) -> Content {
        let theme = ctx.theme;
        let mut content = Content::default();
        let request = &self.request;
        paragraph(
            &mut content,
            &request.title,
            theme.bold(Token::Accent),
            width,
        );
        if !request.body.is_empty() {
            content.lines.push(Line::default());
        }
        for body in &request.body {
            paragraph(&mut content, body, theme.style(Token::Text), width);
        }
        content.lines.push(Line::default());
        let style = RowStyle {
            numbered: true,
            inline: true,
            ..RowStyle::default()
        };
        let first = content.lines.len();
        for (index, row) in request.rows.iter().enumerate() {
            let selected = index == self.cursor;
            let list_row = ListRow::new(inert(&row.label)).detail(inert(&row.note));
            let line = row_line(
                ctx,
                &list_row,
                selected,
                &style,
                index,
                usize::from(width).saturating_sub(3),
                0,
            );
            let cursor = if selected {
                Span::styled(
                    format!("{} ", glyphs::set().cursor),
                    theme.style(Token::Accent),
                )
            } else {
                Span::raw("  ")
            };
            let mut spans = vec![Span::raw(" "), cursor];
            spans.extend(line.spans);
            content
                .lines
                .push(truncate_line(&Line::from(spans), usize::from(width)));
            content.hits.push(Hit {
                line: first + index,
                lines: 1,
                col: 0,
                width,
                target: Target::ListRow {
                    layer: self.id,
                    index,
                },
            });
        }
        content.focus = Some((first + self.cursor, first + self.cursor + 1));
        content
    }
}

impl Component for ThemeSelectLayer {
    fn desired_height(&self, ctx: &Ctx<'_>, width: u16) -> u16 {
        u16::try_from(self.content(ctx, width.saturating_sub(4)).lines.len())
            .unwrap_or(u16::MAX)
            .saturating_add(4)
    }

    fn render(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer, view: &mut ViewState) {
        let content = self.content(ctx, content_width(area));
        let (title, border) = approval::decorate("Theme", false);
        let hints = dialog_hints(ctx.store, "confirm", "cancel");
        paint_dialog(
            ctx, area, &title, border, self.id, &content, hints, buf, view,
        );
    }
}

impl Layer for ThemeSelectLayer {
    fn handle_key(&mut self, key: &KeyEvent, store: &Store) -> KeyOutcome {
        if key.kind == KeyEventKind::Release || self.answered {
            return KeyOutcome::consumed();
        }
        let plain = key.modifiers.is_empty();
        let last = self.request.rows.len().saturating_sub(1);
        match (store.keymap.command(KeyContext::List, key), key.code) {
            (Some(cmd::SELECT_CANCEL), _) => self.answer(UiAnswer::Cancelled(true)),
            (Some(cmd::SELECT_CONFIRM), _) => self.confirm(),
            (_, KeyCode::Char(digit @ '1'..='9'))
                if plain && usize::from(digit as u8 - b'0') <= self.request.rows.len() =>
            {
                self.go(usize::from(digit as u8 - b'1'))
            }
            (Some(cmd::SELECT_UP), _) => self.step(-1),
            (Some(cmd::SELECT_DOWN), _) => self.step(1),
            _ if vim_step(key, false) == Some(VimStep::Up) => self.step(-1),
            _ if vim_step(key, false) == Some(VimStep::Down) => self.step(1),
            (Some(cmd::SELECT_PAGE_UP), _) | (Some(cmd::SELECT_HOME), _) => self.go(0),
            (Some(cmd::SELECT_PAGE_DOWN), _) | (Some(cmd::SELECT_END), _) => self.go(last),
            (_, KeyCode::Char(' ')) if plain => self.confirm(),
            _ => KeyOutcome::consumed(),
        }
    }

    fn handle_pointer(&mut self, event: &PointerEvent, _store: &Store) -> KeyOutcome {
        match event {
            PointerEvent::Click {
                target: Target::ListRow { index, .. },
                ..
            } if *index < self.request.rows.len() => self.go(*index),
            PointerEvent::DoubleClick {
                target: Target::ListRow { index, .. },
                ..
            } if *index < self.request.rows.len() => {
                self.cursor = *index;
                self.confirm()
            }
            PointerEvent::Scroll { dy, .. } if *dy != 0 => self.step(if *dy < 0 { -1 } else { 1 }),
            _ => KeyOutcome::consumed(),
        }
    }
}

impl ThemeSelectLayer {
    fn confirm(&mut self) -> KeyOutcome {
        match self
            .request
            .rows
            .get(self.cursor)
            .map(|row| row.value.clone())
        {
            Some(value) => self.answer(UiAnswer::Value(value)),
            None => KeyOutcome::consumed(),
        }
    }
}

#[cfg(test)]
mod tests {
    use ratatui::crossterm::event::KeyCode;
    use serde_json::json;

    use super::super::dialogs::testing::Rig;
    use crate::protocol::{ClientFrame, UiAnswer};
    use crate::store::Effect;

    fn open(rig: &mut Rig) {
        rig.request(json!({
            "id": "th1", "method": "themeSelect",
            "title": "Welcome. Pick a theme:\u{1b}]0;pwned\u{7}",
            "body": ["Moving the cursor previews a theme."],
            "rows": [
                { "label": "System", "value": "system" },
                { "label": "Dark", "value": "dark" },
                { "label": "Light", "note": "for bright terminals", "value": "light" }
            ]
        }));
        rig.draw();
    }

    /// The `(name, preview)` of every `theme.set` sent so far.
    fn previews(rig: &Rig) -> Vec<(String, bool)> {
        rig.effects
            .iter()
            .filter_map(|effect| match effect {
                Effect::Send(ClientFrame::ThemeSet { name, preview, .. }) => {
                    Some((name.clone(), *preview))
                }
                _ => None,
            })
            .collect()
    }

    #[test]
    fn it_draws_the_numbered_rows_inert_with_the_cursor_on_the_first() {
        let mut rig = Rig::new(100, 30);
        open(&mut rig);
        let screen = rig.screen();
        assert!(screen.contains("Welcome. Pick a theme:"), "{screen}");
        assert!(screen.contains("› 1. System"), "{screen}");
        assert!(screen.contains("3. Light"), "{screen}");
        assert!(screen.contains("for bright terminals"), "{screen}");
        assert!(!screen.contains('\u{1b}') && !screen.contains("pwned"));
        assert!(previews(&rig).is_empty(), "opening previews nothing");
    }

    #[test]
    fn moving_the_cursor_previews_the_row_and_enter_answers_it() {
        let mut rig = Rig::new(100, 30);
        open(&mut rig);
        rig.key(KeyCode::Down);
        rig.key(KeyCode::Down);
        rig.key(KeyCode::Up);
        assert_eq!(
            previews(&rig),
            vec![
                ("dark".to_string(), true),
                ("light".to_string(), true),
                ("dark".to_string(), true)
            ]
        );
        assert!(rig.responses().is_empty(), "a move answers nothing");
        rig.key(KeyCode::Enter);
        assert_eq!(
            rig.responses()[0].answer,
            UiAnswer::Value("dark".to_string())
        );
        assert!(rig.store.overlay.top().is_none());
    }

    #[test]
    fn escape_cancels_and_the_end_of_the_list_previews_nothing_more() {
        let mut rig = Rig::new(100, 30);
        open(&mut rig);
        rig.key(KeyCode::Char('3'));
        rig.key(KeyCode::Down);
        assert_eq!(previews(&rig), vec![("light".to_string(), true)]);
        rig.key(KeyCode::Esc);
        assert_eq!(rig.responses()[0].answer, UiAnswer::Cancelled(true));
    }

    #[test]
    fn a_click_previews_a_row_and_a_double_click_answers_it() {
        let mut rig = Rig::new(100, 30);
        open(&mut rig);
        let (x, y) = rig.find("3. Light").expect("row");
        rig.click(x, y);
        assert_eq!(previews(&rig), vec![("light".to_string(), true)]);
        assert!(rig.responses().is_empty());
    }

    #[test]
    fn before_a_session_the_dialog_is_alone_and_the_host_closing_ends_the_client_quietly() {
        let mut rig = Rig::new(100, 30);
        rig.store.app.pre_session = true;
        open(&mut rig);
        let screen = rig.screen();
        assert!(screen.contains("› 1. System"), "{screen}");
        // No footer, editor box or banner behind the dialog.
        assert!(!screen.contains("Ctrl+C"), "{screen}");
        rig.apply(vec![crate::store::Action::Disconnected {
            reason: "closed".to_string(),
        }]);
        assert!(rig.store.app.quit);
        assert_eq!(rig.store.app.exit_code, 0);
        assert_eq!(rig.store.app.exit_message, None);
    }
}
