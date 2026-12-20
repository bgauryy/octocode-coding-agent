//! A panel the host renders (`panel.open`, `ui.custom`): the client shows its rows and forwards every key press to
//! the host as `panel.key`; the host closes it with `panel.close`. The body size goes to the host (`panel.size`), which
//! renders at that width.

use std::cell::Cell;
use std::time::Instant;

use ratatui::buffer::Buffer;
use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use ratatui::layout::Rect;

use crate::protocol::ClientFrame;
use crate::store::{Action, ExtensionAction, OverlayKind, Store};
use crate::terminal::encode::encode_key;
use crate::text::ansi::parse_line_in;
use crate::theme::Token;
use crate::ui::ViewState;
use crate::ui::component::{Component, Ctx, KeyOutcome, Layer};
use crate::ui::interact::{Accepts, Region, Target};
use crate::ui::pointer::PointerEvent;

use super::list_kit::{frame, modal_rect};

pub struct PanelLayer {
    panel_id: String,
    body: Cell<(u16, u16)>,
    sent_size: Option<(u16, u16)>,
}

impl PanelLayer {
    pub fn new(panel_id: &str) -> Self {
        Self {
            panel_id: panel_id.to_string(),
            body: Cell::new((0, 0)),
            sent_size: None,
        }
    }
}

impl Component for PanelLayer {
    fn desired_height(&self, _ctx: &Ctx<'_>, _width: u16) -> u16 {
        u16::MAX
    }

    fn render(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer, view: &mut ViewState) {
        let Some(panel) = ctx.store.extension.panel(&self.panel_id) else {
            return;
        };
        let rect = modal_rect(area, area.width, area.height);
        let layer_id = ctx
            .store
            .overlay
            .stack()
            .iter()
            .rev()
            .find(|entry| matches!(&entry.kind, OverlayKind::Panel { panel_id } if *panel_id == self.panel_id))
            .map_or(0, |entry| entry.id);
        let inner = frame(
            ctx,
            rect,
            panel.title.as_deref().unwrap_or(""),
            Token::BorderAccent,
            buf,
        );
        self.body.set((inner.width, inner.height));
        if inner.width > 0 && inner.height > 0 {
            view.interact.add(
                Region::scrollable(inner, Target::LayerBody { layer: layer_id })
                    .accepts(Accepts::SCROLL),
            );
        }
        for (row, text) in panel
            .lines
            .iter()
            .take(usize::from(inner.height))
            .enumerate()
        {
            let y = inner.y + u16::try_from(row).unwrap_or(0);
            buf.set_line(
                inner.x,
                y,
                &parse_line_in(text, ctx.theme.mode),
                inner.width,
            );
        }
    }
}

impl Layer for PanelLayer {
    fn handle_key(&mut self, key: &KeyEvent, _store: &Store) -> KeyOutcome {
        if key.kind == KeyEventKind::Release {
            return KeyOutcome::consumed();
        }
        match encode_key(key) {
            Some(data) => KeyOutcome::action(Action::Extension(ExtensionAction::Send(
                ClientFrame::PanelKey {
                    id: self.panel_id.clone(),
                    data,
                },
            ))),
            None => KeyOutcome::consumed(),
        }
    }

    fn handle_pointer(&mut self, event: &PointerEvent, _store: &Store) -> KeyOutcome {
        if let PointerEvent::Scroll { dy, .. } = event
            && *dy != 0
        {
            let code = if *dy > 0 { KeyCode::Down } else { KeyCode::Up };
            if let Some(data) = encode_key(&KeyEvent::new(code, KeyModifiers::NONE)) {
                return KeyOutcome::action(Action::Extension(ExtensionAction::Send(
                    ClientFrame::PanelKey {
                        id: self.panel_id.clone(),
                        data,
                    },
                )));
            }
        }
        KeyOutcome::consumed()
    }

    fn tick(&mut self, _now: Instant, _store: &Store) -> Vec<Action> {
        let (width, height) = self.body.get();
        if width == 0 || height == 0 || self.sent_size == Some((width, height)) {
            return Vec::new();
        }
        self.sent_size = Some((width, height));
        vec![Action::Extension(ExtensionAction::PanelSize {
            id: self.panel_id.clone(),
            width,
            height,
        })]
    }
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use ratatui::crossterm::event::{KeyCode, KeyModifiers};
    use serde_json::json;

    use super::*;
    use crate::protocol::decode_host_line;
    use crate::store::reduce;
    use crate::theme::Theme;
    use crate::ui::layers;

    fn host(store: &mut Store, value: serde_json::Value) {
        let frame = decode_host_line(&value.to_string()).expect("decodes");
        reduce(store, Action::Host(frame));
    }

    fn frames(actions: &[Action]) -> Vec<serde_json::Value> {
        actions
            .iter()
            .filter_map(|action| match action {
                Action::Extension(ExtensionAction::Send(frame)) => {
                    Some(serde_json::to_value(frame).unwrap())
                }
                _ => None,
            })
            .collect()
    }

    fn esc() -> KeyEvent {
        KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE)
    }

    #[test]
    fn a_panel_draws_the_hosts_styled_rows_and_forwards_keys_to_it() {
        let mut store = Store::new();
        host(
            &mut store,
            json!({ "type": "panel.open", "id": "p1", "title": "Gallery",
            "lines": ["\u{1b}[1mhello\u{1b}[0m world"] }),
        );
        let mut view = ViewState::new();
        view.layers.sync(&store);
        let theme = Theme::octocode_dark(crate::theme::ColorMode::TrueColor);
        let area = Rect::new(0, 0, 40, 10);
        let mut buf = Buffer::empty(area);
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let layer = PanelLayer::new("p1");
        layer.render(&ctx, area, &mut buf, &mut view);
        let screen: String = (0..area.height)
            .map(|y| {
                (0..area.width)
                    .map(|x| buf[(x, y)].symbol().to_string())
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join("\n");
        assert!(screen.contains("hello world"), "{screen}");
        assert!(!screen.contains('\u{1b}'));
        assert!(screen.contains("Gallery"));

        let actions = layers::route_key(&mut view, &esc(), &store, Instant::now());
        assert_eq!(
            frames(&actions),
            [json!({ "type": "panel.key", "id": "p1", "data": "\u{1b}" })]
        );
    }

    #[test]
    fn a_drawn_panel_reports_its_body_size_to_the_host() {
        let mut store = Store::new();
        host(
            &mut store,
            json!({ "type": "panel.open", "id": "p1", "lines": [] }),
        );
        let mut view = ViewState::new();
        let theme = Theme::octocode_dark(crate::theme::ColorMode::TrueColor);
        let area = Rect::new(0, 0, 50, 12);
        let mut buf = Buffer::empty(area);
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let mut layer = PanelLayer::new("p1");
        assert!(
            layer.tick(Instant::now(), &store).is_empty(),
            "nothing drawn yet"
        );
        layer.render(&ctx, area, &mut buf, &mut view);
        let ticked = layer.tick(Instant::now(), &store);
        let Some(Action::Extension(ExtensionAction::PanelSize { id, width, height })) =
            ticked.first()
        else {
            panic!("no size: {ticked:?}");
        };
        assert_eq!(id, "p1");
        assert!(*width > 30 && *width <= 46, "{width}");
        assert!(*height > 5 && *height <= 10, "{height}");
        // Same size on subsequent ticks emits nothing (deduplicated).
        assert!(
            layer.tick(Instant::now(), &store).is_empty(),
            "unchanged size must not re-emit PanelSize"
        );
        // Resizing emits PanelSize once for the new dimensions.
        let bigger = Rect::new(0, 0, 70, 20);
        let mut buf2 = Buffer::empty(bigger);
        layer.render(&ctx, bigger, &mut buf2, &mut view);
        let resized = layer.tick(Instant::now(), &store);
        assert_eq!(resized.len(), 1);
        assert!(matches!(
            resized[0],
            Action::Extension(ExtensionAction::PanelSize { .. })
        ));
        assert!(layer.tick(Instant::now(), &store).is_empty());
        // Scrollable region is registered and mouse wheel forwards as Down/Up PanelKey.
        assert!(
            view.interact
                .at(ratatui::layout::Position::new(10, 5))
                .is_some_and(|region| region.accepts.contains(Accepts::SCROLL)),
            "panel body must register a scrollable Region"
        );
        let scroll = PointerEvent::Scroll {
            target: Some(Target::LayerBody { layer: 1 }),
            pos: ratatui::layout::Position::new(10, 5),
            dx: 0,
            dy: 1,
        };
        let wheeled = match layer.handle_pointer(&scroll, &store) {
            KeyOutcome::Consumed(actions) => frames(&actions),
            KeyOutcome::Pass => Vec::new(),
        };
        assert_eq!(
            wheeled,
            [json!({ "type": "panel.key", "id": "p1", "data": "\u{1b}[B" })]
        );
    }

    #[test]
    fn keys_reach_the_input_listener_only_while_the_host_watches() {
        let mut store = Store::new();
        let mut view = ViewState::new();
        let quiet = layers::route_key(&mut view, &esc(), &store, Instant::now());
        assert!(frames(&quiet).is_empty());
        host(&mut store, json!({ "type": "input.watch", "on": true }));
        let heard = layers::route_key(&mut view, &esc(), &store, Instant::now());
        assert_eq!(
            frames(&heard),
            [json!({ "type": "input.key", "data": "\u{1b}" })]
        );
        host(&mut store, json!({ "type": "input.watch", "on": false }));
        assert!(
            frames(&layers::route_key(
                &mut view,
                &esc(),
                &store,
                Instant::now()
            ))
            .is_empty()
        );
    }
}
