//! The folder and worktree trust prompt (`ui.request trust`).
//!
//! Ports `modes/interactive/components/trust-prompt.ts`:
//! the title and the folder in bold, the body paragraphs, the muted detail line, three to five
//! numbered answers with the safe one first (`Not now`; `No` for a worktree), a muted footnote, and `enter confirm ·
//! esc cancel`.
//!
//! - The cursor starts on the first row; digits and the arrows only move it; a click only selects (the first answer
//!   is a safe one, `clickMayConfirm`).
//! - Enter and space are inert for `armDelayMs` after the prompt appears, so a key typed ahead cannot answer a
//!   question nobody looked at. Esc is not delayed and answers `not-now`.
//! - Every dynamic string (a folder name can hold terminal controls) is drawn inert.
//! - The answer is the chosen row's `value` (`folder`, `parent`, `grandparent`, `refuse`, `not-now`).

use std::time::{Duration, Instant};

use ratatui::buffer::Buffer;
use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyEventKind};
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};

use crate::keymap::{KeyContext, cmd};
use crate::protocol::{TrustRequest, UiAnswer, UiRequest};
use crate::store::{Action, OverlayAction, Store};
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

/// The trust dialog layer.
pub struct TrustLayer {
    id: u64,
    request_id: String,
    request: TrustRequest,
    cursor: usize,
    shown_at: Instant,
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

impl TrustLayer {
    pub fn new(id: u64, request_id: &str, store: &Store) -> Option<Self> {
        let Some(UiRequest::Trust(request)) = store.overlay.ui_request(request_id) else {
            return None;
        };
        Some(Self {
            id,
            request_id: request_id.to_string(),
            request: (**request).clone(),
            // The safe answer starts selected, so a bare Enter grants nothing.
            cursor: 0,
            shown_at: store.now,
            answered: false,
        })
    }

    fn arm_delay(&self) -> Duration {
        Duration::from_millis(self.request.arm_delay_ms)
    }

    fn armed(&self, now: Instant) -> bool {
        now.saturating_duration_since(self.shown_at) >= self.arm_delay()
    }

    fn answer(&mut self, value: &str) -> KeyOutcome {
        self.answered = true;
        KeyOutcome::action(Action::Overlay(OverlayAction::AnswerUi {
            request_id: self.request_id.clone(),
            answer: UiAnswer::Value(value.to_string()),
        }))
    }

    /// Enter or space: answers the highlighted row once the arm delay passed.
    fn confirm(&mut self, now: Instant) -> KeyOutcome {
        if !self.armed(now) {
            return KeyOutcome::consumed();
        }
        match self
            .request
            .rows
            .get(self.cursor)
            .map(|row| row.value.clone())
        {
            Some(value) => self.answer(&value),
            None => KeyOutcome::consumed(),
        }
    }

    fn step(&mut self, delta: isize) {
        let last = self.request.rows.len().saturating_sub(1);
        self.cursor = self.cursor.saturating_add_signed(delta).min(last);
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
        if !request.subject.is_empty() {
            paragraph(
                &mut content,
                &request.subject,
                theme.bold(Token::Text),
                width,
            );
        }
        content.lines.push(Line::default());
        for body in &request.body {
            paragraph(&mut content, body, theme.style(Token::Text), width);
        }
        if !request.detail.is_empty() {
            content.lines.push(Line::default());
            paragraph(
                &mut content,
                &request.detail,
                theme.style(Token::Muted),
                width,
            );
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
        if let Some(footnote) = &request.footnote {
            content.lines.push(Line::default());
            paragraph(&mut content, footnote, theme.style(Token::Muted), width);
        }
        content
    }
}

impl Component for TrustLayer {
    fn desired_height(&self, ctx: &Ctx<'_>, width: u16) -> u16 {
        u16::try_from(self.content(ctx, width.saturating_sub(4)).lines.len())
            .unwrap_or(u16::MAX)
            .saturating_add(4)
    }

    fn render(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer, view: &mut ViewState) {
        let content = self.content(ctx, content_width(area));
        let (title, border) = approval::decorate("Trust", false);
        // `dialogHints("confirm")`: the rows show their numbers, so no move hint.
        let hints = dialog_hints(ctx.store, "confirm", "cancel");
        paint_dialog(
            ctx, area, &title, border, self.id, &content, hints, buf, view,
        );
    }
}

impl Layer for TrustLayer {
    fn handle_key(&mut self, key: &KeyEvent, store: &Store) -> KeyOutcome {
        if key.kind == KeyEventKind::Release || self.answered {
            return KeyOutcome::consumed();
        }
        let plain = key.modifiers.is_empty();
        match (store.keymap.command(KeyContext::List, key), key.code) {
            (Some(cmd::SELECT_CANCEL), _) => self.answer("not-now"),
            (Some(cmd::SELECT_CONFIRM), _) => self.confirm(store.now),
            (_, KeyCode::Char(digit @ '1'..='9'))
                if plain && usize::from(digit as u8 - b'0') <= self.request.rows.len() =>
            {
                self.cursor = usize::from(digit as u8 - b'1');
                KeyOutcome::consumed()
            }
            (Some(cmd::SELECT_UP), _) => {
                self.step(-1);
                KeyOutcome::consumed()
            }
            (Some(cmd::SELECT_DOWN), _) => {
                self.step(1);
                KeyOutcome::consumed()
            }
            _ if vim_step(key, false) == Some(VimStep::Up) => {
                self.step(-1);
                KeyOutcome::consumed()
            }
            _ if vim_step(key, false) == Some(VimStep::Down) => {
                self.step(1);
                KeyOutcome::consumed()
            }
            (Some(cmd::SELECT_PAGE_UP), _) | (Some(cmd::SELECT_HOME), _) => {
                self.cursor = 0;
                KeyOutcome::consumed()
            }
            (Some(cmd::SELECT_PAGE_DOWN), _) | (Some(cmd::SELECT_END), _) => {
                self.cursor = self.request.rows.len().saturating_sub(1);
                KeyOutcome::consumed()
            }
            (_, KeyCode::Char(' ')) if plain => self.confirm(store.now),
            _ => KeyOutcome::consumed(),
        }
    }

    fn handle_pointer(&mut self, event: &PointerEvent, _store: &Store) -> KeyOutcome {
        // A click only selects: the other answers grant or record trust.
        match event {
            PointerEvent::Click {
                target: Target::ListRow { index, .. },
                ..
            }
            | PointerEvent::DoubleClick {
                target: Target::ListRow { index, .. },
                ..
            } if *index < self.request.rows.len() => self.cursor = *index,
            PointerEvent::Scroll { dy, .. } if *dy != 0 => self.step(if *dy < 0 { -1 } else { 1 }),
            _ => {}
        }
        KeyOutcome::consumed()
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use ratatui::crossterm::event::KeyCode;
    use serde_json::{Value, json};

    use super::super::dialogs::testing::Rig;
    use crate::protocol::UiAnswer;
    use crate::text::str_width;

    fn rows(parent: bool, grandparent: bool) -> Value {
        let mut rows = vec![
            json!({ "label": "Not now", "note": "exit; ask again next time", "value": "not-now" }),
            json!({ "label": "Trust this folder", "note": "(recommended)", "value": "folder" }),
        ];
        if parent {
            rows.push(json!({ "label": "Trust parent work", "note": "everything under ~/work", "value": "parent" }));
        }
        if grandparent {
            rows.push(json!({ "label": "Trust grandparent code", "note": "everything under ~/code", "value": "grandparent" }));
        }
        rows.push(json!({ "label": "Do not trust", "note": "exit; remember this choice", "value": "refuse" }));
        json!(rows)
    }

    fn trust(rig: &mut Rig, rows: Value) {
        rig.request(json!({
            "id": "t1", "method": "trust",
            "title": "Do you trust this folder?",
            "subject": "/work/app\u{1b}]0;pwned\u{7}",
            "body": ["Octocode can read and change files here.", "Nothing here has been read or run yet."],
            "detail": "Found here: AGENTS.md, .mcp.json",
            "footnote": "Folders above this one cannot be trusted.",
            "rows": rows,
            "armDelayMs": 300
        }));
        rig.draw();
    }

    fn arm(rig: &mut Rig) {
        rig.store.now += Duration::from_millis(400);
    }

    #[test]
    fn the_prompt_draws_its_text_and_numbered_answers_starting_on_the_safe_one() {
        for (width, height) in [(100, 30), (60, 26), (34, 24)] {
            let mut rig = Rig::new(width, height);
            trust(&mut rig, rows(true, true));
            let screen = rig.screen();
            assert!(screen.contains("Do you trust this folder?"), "{screen}");
            assert!(screen.contains("› 1. Not now"), "{screen}");
            // The hint line is `dialogHints("confirm")`: Enter's verb, then Esc's; no move hint (narrow: Esc only).
            assert!(screen.contains("cancel"), "{screen}");
            assert!(!screen.contains("move"), "{screen}");
            // A short terminal windows the dialog around the cursor row; the roomy ones show everything.
            if width >= 60 {
                assert!(screen.contains("enter confirm · esc"), "{screen}");
                assert!(screen.contains("2. Trust this folder"), "{screen}");
                assert!(screen.contains("5. Do not trust"), "{screen}");
                assert!(screen.contains("Found here: AGENTS.md"), "{screen}");
                assert!(screen.contains("cannot be trusted"), "{screen}");
            }
            assert!(
                !screen.contains('\u{1b}') && !screen.contains("pwned"),
                "the folder text is inert"
            );
            for y in 0..height {
                assert!(
                    str_width(&rig.row(y)) <= usize::from(width),
                    "{width}x{height} row {y}"
                );
            }
        }
        // Three answers when the folder has no parent to offer.
        let mut rig = Rig::new(100, 30);
        trust(&mut rig, rows(false, false));
        assert!(rig.screen().contains("3. Do not trust"), "{}", rig.screen());
        assert!(!rig.screen().contains("4."), "{}", rig.screen());
    }

    #[test]
    fn enter_is_inert_until_the_arm_delay_has_passed() {
        let mut rig = Rig::new(100, 30);
        trust(&mut rig, rows(true, false));
        rig.key(KeyCode::Enter);
        assert!(
            rig.responses().is_empty(),
            "a key typed ahead answers nothing"
        );
        rig.key(KeyCode::Char(' '));
        assert!(rig.responses().is_empty());
        arm(&mut rig);
        rig.key(KeyCode::Enter);
        assert_eq!(
            rig.responses()[0].answer,
            UiAnswer::Value("not-now".to_string())
        );
    }

    #[test]
    fn digits_and_arrows_only_move_and_enter_answers_the_row_value() {
        let mut rig = Rig::new(100, 30);
        trust(&mut rig, rows(true, true));
        arm(&mut rig);
        rig.key(KeyCode::Char('3'));
        assert!(rig.responses().is_empty(), "a digit never answers");
        rig.key(KeyCode::Down);
        rig.key(KeyCode::Enter);
        assert_eq!(
            rig.responses()[0].answer,
            UiAnswer::Value("grandparent".to_string())
        );
        assert_eq!(rig.responses().len(), 1);
        assert!(rig.store.overlay.top().is_none());
    }

    #[test]
    fn escape_answers_not_now_even_before_the_arm_delay() {
        let mut rig = Rig::new(100, 30);
        trust(&mut rig, rows(true, false));
        rig.key(KeyCode::Esc);
        assert_eq!(
            rig.responses()[0].answer,
            UiAnswer::Value("not-now".to_string())
        );
    }

    #[test]
    fn a_click_only_selects_a_row() {
        let mut rig = Rig::new(100, 30);
        trust(&mut rig, rows(true, false));
        arm(&mut rig);
        let (x, y) = rig.find("2. Trust this folder").expect("row");
        rig.click(x, y);
        rig.draw();
        assert!(
            rig.screen().contains("› 2. Trust this folder"),
            "{}",
            rig.screen()
        );
        rig.click(x, y);
        rig.click(x, y);
        assert!(rig.responses().is_empty(), "clicks never grant trust");
        rig.key(KeyCode::Enter);
        assert_eq!(
            rig.responses()[0].answer,
            UiAnswer::Value("folder".to_string())
        );
    }

    #[test]
    fn a_dismissal_by_the_host_closes_the_prompt_without_an_answer() {
        let mut rig = Rig::new(100, 30);
        trust(&mut rig, rows(true, false));
        rig.host(json!({ "type": "ui.dismiss", "id": "t1" }));
        rig.draw();
        assert!(rig.responses().is_empty());
        assert!(rig.store.overlay.top().is_none());
    }
}
