//! `/links`: the links the client drew in the transcript, newest first. Each frame records the link regions
//! the base screen registered (`view.interact.links()`, the single source of truth for click rectangles), bottom-most
//! first, and keeps the ones that scrolled away behind them. Enter asks the host to open the link (`open`); `c`
//! copies the destination, `m` the Markdown link, `p` the file path, and `l` its location. The host owns opening and the
//! allow-list (it opens only targets it sent).

use std::cell::RefCell;
use std::collections::HashSet;

use ratatui::buffer::Buffer;
use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};

use crate::protocol::OpenTarget;
use crate::store::{Action, Outgoing, OverlayAction, Store};
use crate::text::sanitize::sanitize_terminal_text;
use crate::theme::Token;
use crate::ui::ViewState;
use crate::ui::component::{Component, Ctx, Hint, KeyOutcome, Layer};
use crate::ui::pointer::PointerEvent;

use super::list_kit::{ListOutcome, ListRow, ListState, frame, hint_line, key_text, modal_rect};

/// Links remembered at most.
const MAX_LINKS: usize = 200;

/// Match the editor handoff's positive `#Lline[:column]` fragment. Other anchors are not positions.
fn position(fragment: &str) -> Option<&str> {
    let value = fragment.strip_prefix('L')?;
    let (line, column) = value
        .split_once(':')
        .map_or((value, None), |(l, c)| (l, Some(c)));
    let valid = |n: &str| {
        !n.starts_with('0') && n.bytes().all(|b| b.is_ascii_digit()) && n.parse::<u32>().is_ok()
    };
    (valid(line) && column.is_none_or(valid)).then_some(value)
}

fn file_location(url: &str, include_position: bool) -> Option<String> {
    let parsed = url::Url::parse(url).ok()?;
    if parsed.scheme() != "file" {
        return None;
    }
    let mut path = parsed
        .to_file_path()
        .ok()?
        .into_os_string()
        .into_string()
        .ok()?;
    if path.chars().any(char::is_control) {
        return None;
    }
    if include_position && let Some(pos) = parsed.fragment().and_then(position) {
        path.push(':');
        path.push_str(pos);
    }
    Some(path)
}

/// How a link reads in the list: a file link as `path:line:column`, anything else as its URL.
pub fn display(url: &str) -> String {
    let location = file_location(url, true);
    sanitize_terminal_text(location.as_deref().unwrap_or(url)).into_owned()
}

/// The Markdown link `[label](url)` with the brackets and parentheses escaped as `/links` copies it.
pub fn markdown_link(label: &str, url: &str) -> String {
    let label = label
        .replace('\\', "\\\\")
        .replace('[', "\\[")
        .replace(']', "\\]");
    let url = url.replace('(', "%28").replace(')', "%29");
    format!("[{label}]({url})")
}

/// The `/links` layer.
pub struct LinksLayer {
    id: u64,
    /// Destinations, newest first.
    links: RefCell<Vec<String>>,
    list: RefCell<ListState>,
    /// The destination under the cursor, so a reorder keeps the selection on it.
    selected_url: RefCell<Option<String>>,
}

impl LinksLayer {
    pub fn new(id: u64) -> Self {
        Self {
            id,
            links: RefCell::new(Vec::new()),
            list: RefCell::new(ListState::default()),
            selected_url: RefCell::new(None),
        }
    }

    /// Records the link regions of this frame: bottom-most (newest) first, then those no longer on screen.
    fn record(&self, view: &ViewState) {
        let mut visible: Vec<_> = view.interact.links().collect();
        visible.sort_by_key(|(rect, _)| std::cmp::Reverse((rect.y, rect.x)));
        // Wrapped fragments share a URL. Deduplicate before copying, and stop at the history cap.
        let mut seen = HashSet::new();
        let previous = self.links.borrow();
        let merged: Vec<_> = visible
            .into_iter()
            .map(|(_, url)| url)
            .chain(previous.iter().map(String::as_str))
            .filter(|url| seen.insert(*url))
            .take(MAX_LINKS)
            .map(str::to_owned)
            .collect();
        drop(previous);
        let mut list = self.list.borrow_mut();
        let selected_url = self.selected_url.borrow().clone();
        match selected_url.and_then(|url| merged.iter().position(|candidate| *candidate == url)) {
            Some(position) => list.selected = position,
            None => list.selected = list.selected.min(merged.len().saturating_sub(1)),
        }
        *self.selected_url.borrow_mut() = merged.get(list.selected).cloned();
        *self.links.borrow_mut() = merged;
    }

    fn remember_selection(&self) {
        let selected = self.list.borrow().selected;
        *self.selected_url.borrow_mut() = self.links.borrow().get(selected).cloned();
    }

    fn current(&self) -> Option<String> {
        self.links
            .borrow()
            .get(self.list.borrow().selected)
            .cloned()
    }

    fn open(&self) -> KeyOutcome {
        let Some(url) = self.current() else {
            return KeyOutcome::consumed();
        };
        KeyOutcome::Consumed(vec![
            Action::Send(Outgoing::Open(OpenTarget::Url { url })),
            Action::Overlay(OverlayAction::Close(self.id)),
        ])
    }

    fn copy(&self, text: String) -> KeyOutcome {
        KeyOutcome::Consumed(vec![
            Action::Copy(text),
            Action::Overlay(OverlayAction::Close(self.id)),
        ])
    }

    fn hint_set(&self, store: &Store) -> Vec<Hint> {
        let mut hints = Vec::new();
        let url = self.current();
        if url.is_some() {
            hints.push(hint(
                key_text(store, crate::keymap::cmd::SELECT_CONFIRM),
                "open",
                0,
            ));
            hints.push(hint("c", "copy", 1));
            hints.push(hint("m", "markdown", 2));
            if url
                .as_deref()
                .is_some_and(|url| file_location(url, false).is_some())
            {
                hints.push(hint("p", "path", 3));
                hints.push(hint("l", "location", 3));
            }
        }
        hints.push(hint(
            key_text(store, crate::keymap::cmd::SELECT_CANCEL),
            "close",
            0,
        ));
        hints
    }
}

fn hint(key: impl Into<String>, label: &str, rank: u8) -> Hint {
    Hint {
        key: key.into(),
        label: label.into(),
        rank,
    }
}

impl Component for LinksLayer {
    fn desired_height(&self, _ctx: &Ctx<'_>, _width: u16) -> u16 {
        u16::try_from(self.links.borrow().len().clamp(1, 16)).unwrap_or(16) + 4
    }

    fn render(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer, view: &mut ViewState) {
        self.record(view);
        let rect = modal_rect(
            area,
            crate::ui::design::Overlay::Large.width(),
            self.desired_height(ctx, area.width),
        );
        let inner = frame(ctx, rect, "References", Token::BorderAccent, buf);
        if inner.width == 0 || inner.height < 2 {
            return;
        }
        let body = Rect {
            height: inner.height - 1,
            ..inner
        };
        let links = self.links.borrow();
        let mut pos = None;
        if links.is_empty() {
            buf.set_line(
                body.x,
                body.y,
                &Line::from(Span::styled(
                    format!(
                        "  No links yet{}esc closes",
                        crate::theme::glyphs::set().sep
                    ),
                    ctx.theme.style(Token::Muted),
                )),
                body.width,
            );
        } else {
            let rows: Vec<ListRow> = links
                .iter()
                .enumerate()
                .map(|(index, url)| ListRow::new(format!("{}. {}", index + 1, display(url))))
                .collect();
            let visible: Vec<usize> = (0..rows.len()).collect();
            let style = super::list_kit::RowStyle {
                foot_in_hint: true,
                ..super::list_kit::RowStyle::default()
            };
            let mut list = self.list.borrow_mut();
            list.render_styled(ctx, body, &rows, &visible, self.id, buf, view, &style);
            pos = super::list_kit::position(list.window_position(visible.len()), visible.len());
        }
        buf.set_line(
            inner.x,
            inner.bottom() - 1,
            &hint_line(
                ctx,
                &self.hint_set(ctx.store),
                usize::from(inner.width),
                pos.as_deref(),
            ),
            inner.width,
        );
    }
}

impl Layer for LinksLayer {
    fn handle_key(&mut self, key: &KeyEvent, store: &Store) -> KeyOutcome {
        if key.kind == KeyEventKind::Release {
            return KeyOutcome::consumed();
        }
        if let KeyCode::Char(ch) = key.code
            && !key
                .modifiers
                .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT | KeyModifiers::SUPER)
            && let Some(url) = self.current()
        {
            match ch {
                'c' => return self.copy(url),
                'm' => return self.copy(markdown_link(&display(&url), &url)),
                'p' | 'l' => {
                    if let Some(path) = file_location(&url, ch == 'l') {
                        return self.copy(path);
                    }
                    return KeyOutcome::consumed();
                }
                _ => {}
            }
        }
        let count = self.links.borrow().len();
        let visible: Vec<usize> = (0..count).collect();
        let outcome = self
            .list
            .borrow_mut()
            .handle_key(key, store, &visible, false);
        self.remember_selection();
        match outcome {
            ListOutcome::Confirm(_) => self.open(),
            ListOutcome::Cancel => {
                KeyOutcome::action(Action::Overlay(OverlayAction::Close(self.id)))
            }
            _ => KeyOutcome::consumed(),
        }
    }

    fn handle_pointer(&mut self, event: &PointerEvent, _store: &Store) -> KeyOutcome {
        let count = self.links.borrow().len();
        let visible: Vec<usize> = (0..count).collect();
        let outcome = self.list.borrow_mut().handle_pointer(event, &visible);
        self.remember_selection();
        match outcome {
            ListOutcome::Confirm(_) => self.open(),
            _ => KeyOutcome::consumed(),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use ratatui::layout::Position;

    use super::*;
    use crate::protocol::ClientFrame;
    use crate::store::{Effect, reduce};
    use crate::text::str_width;
    use crate::theme::Theme;
    use crate::ui::interact::{Region, Target};

    fn press(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    /// A base screen with the given links at the given rows, then the layer on top.
    fn draw(layer: &LinksLayer, store: &Store, links: &[(u16, &str)], width: u16) -> Buffer {
        let theme = Theme::default();
        let ctx = Ctx::new(store, &theme, Instant::now(), 0.0);
        let area = Rect::new(0, 0, width, 14);
        let mut buf = Buffer::empty(area);
        let mut view = ViewState::new();
        for (y, url) in links {
            view.interact.add(Region::new(
                Rect::new(1, *y, 8, 1),
                Target::Link {
                    url: (*url).to_string(),
                },
            ));
        }
        layer.render(&ctx, area, &mut buf, &mut view);
        buf
    }

    fn text(buf: &Buffer) -> String {
        (0..buf.area.height)
            .map(|y| {
                let mut row = String::new();
                let mut x = 0;
                while x < buf.area.width {
                    let symbol = buf[(x, y)].symbol();
                    x += u16::try_from(str_width(symbol).max(1)).unwrap_or(1);
                    row.push_str(symbol);
                }
                row
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    fn run(outcome: KeyOutcome, store: &mut Store) -> Vec<Effect> {
        let KeyOutcome::Consumed(actions) = outcome else {
            return Vec::new();
        };
        actions
            .into_iter()
            .flat_map(|action| reduce(store, action))
            .collect()
    }

    const LINKS: [(u16, &str); 3] = [
        (2, "https://example.com/old"),
        (5, "file:///work/src/main.rs#L12"),
        (9, "https://example.com/new"),
    ];

    #[test]
    fn lists_links_newest_first_and_remembers_scrolled_away_ones() {
        let store = Store::new();
        let layer = LinksLayer::new(1);
        let buf = draw(&layer, &store, &LINKS, 80);
        let shown = text(&buf);
        let new = shown.find("https://example.com/new").expect("new");
        let file = shown.find("/work/src/main.rs:12").expect("file");
        let old = shown.find("https://example.com/old").expect("old");
        assert!(new < file && file < old, "{shown}");
        // The next frame no longer shows the old link; it stays listed after the visible ones.
        let buf = draw(&layer, &store, &LINKS[1..], 80);
        assert!(text(&buf).contains("https://example.com/old"));
    }

    #[test]
    fn distinguishes_columns_and_copies_the_exact_selected_location() {
        let mut store = Store::new();
        let id = store.overlay.push(crate::store::OverlayKind::Links);
        let mut layer = LinksLayer::new(id);
        let links = [
            (2, "file:///work/a%20b.rs#L12:3"),
            (5, "file:///work/a%20b.rs#L12:8"),
        ];
        let shown = text(&draw(&layer, &store, &links, 80));
        assert!(shown.contains("/work/a b.rs:12:3"), "{shown}");
        assert!(shown.contains("/work/a b.rs:12:8"), "{shown}");
        layer.handle_key(&press(KeyCode::Down), &store);
        let effects = run(
            layer.handle_key(&press(KeyCode::Char('l')), &store),
            &mut store,
        );
        assert!(matches!(
            effects.as_slice(),
            [Effect::CopyToClipboard(copied)] if copied == "/work/a b.rs:12:3"
        ));
    }

    #[test]
    fn location_matches_editor_fragments_and_rejects_control_characters() {
        let url = "file:///work/src/a.rs#L12:3";
        assert_eq!(file_location(url, false).as_deref(), Some("/work/src/a.rs"));
        assert_eq!(
            markdown_link(&display(url), url),
            "[/work/src/a.rs:12:3](file:///work/src/a.rs#L12:3)"
        );
        for fragment in ["L0", "L12:0", "L02", "L12:3:4", "notes"] {
            assert_eq!(
                display(&format!("file:///work/a.rs#{fragment}")),
                "/work/a.rs"
            );
        }
        assert!(file_location("file:///work/a%0Ab.rs#L12:3", true).is_none());
    }

    #[test]
    fn repeated_regions_count_once_and_only_the_newest_destinations_survive() {
        let store = Store::new();
        let layer = LinksLayer::new(1);
        let urls: Vec<_> = (0..MAX_LINKS + 5)
            .map(|i| format!("https://example.org/{i}"))
            .collect();
        let regions: Vec<_> = urls
            .iter()
            .enumerate()
            .flat_map(|(i, url)| [(u16::try_from(i).expect("row"), url.as_str()); 2])
            .collect();
        draw(&layer, &store, &regions, 80);
        let links = layer.links.borrow();
        assert_eq!(links.len(), MAX_LINKS);
        assert!(links.iter().eq(urls.iter().rev().take(MAX_LINKS)));
    }

    #[test]
    fn enter_sends_open_for_the_selected_link_and_closes() {
        let mut store = Store::new();
        let id = store.overlay.push(crate::store::OverlayKind::Links);
        let mut layer = LinksLayer::new(id);
        draw(&layer, &store, &LINKS, 80);
        layer.handle_key(&press(KeyCode::Down), &store);
        let effects = run(layer.handle_key(&press(KeyCode::Enter), &store), &mut store);
        // `Outgoing::Open` goes out as the `open` frame (WIRE.md §5).
        let [Effect::Send(ClientFrame::Open { target, .. })] = effects.as_slice() else {
            panic!("{effects:?}");
        };
        assert_eq!(target, "file:///work/src/main.rs#L12");
        assert!(store.overlay.top().is_none());
    }

    #[test]
    fn c_copies_the_destination_m_the_markdown_and_p_the_path() {
        let mut store = Store::new();
        let id = store.overlay.push(crate::store::OverlayKind::Links);
        let mut layer = LinksLayer::new(id);
        draw(&layer, &store, &LINKS, 80);
        let effects = run(
            layer.handle_key(&press(KeyCode::Char('c')), &store),
            &mut store,
        );
        assert!(matches!(
            effects.as_slice(),
            [Effect::CopyToClipboard(copied)] if copied == "https://example.com/new"
        ));

        let mut store = Store::new();
        let id = store.overlay.push(crate::store::OverlayKind::Links);
        let mut layer = LinksLayer::new(id);
        draw(&layer, &store, &LINKS, 80);
        layer.handle_key(&press(KeyCode::Down), &store);
        let effects = run(
            layer.handle_key(&press(KeyCode::Char('p')), &store),
            &mut store,
        );
        assert!(matches!(
            effects.as_slice(),
            [Effect::CopyToClipboard(copied)] if copied == "/work/src/main.rs"
        ));
    }

    #[test]
    fn file_shortcuts_do_nothing_for_a_web_link() {
        let mut store = Store::new();
        let id = store.overlay.push(crate::store::OverlayKind::Links);
        let mut layer = LinksLayer::new(id);
        draw(&layer, &store, &LINKS, 80);
        for key in ['l', 'p'] {
            let effects = run(
                layer.handle_key(&press(KeyCode::Char(key)), &store),
                &mut store,
            );
            assert!(effects.is_empty());
            assert!(store.overlay.top().is_some());
        }
    }

    #[test]
    fn copy_letters_with_alt_or_super_do_nothing() {
        let mut store = Store::new();
        let id = store.overlay.push(crate::store::OverlayKind::Links);
        let mut layer = LinksLayer::new(id);
        draw(&layer, &store, &LINKS, 80);
        for modifiers in [KeyModifiers::ALT, KeyModifiers::SUPER] {
            for letter in ['c', 'm', 'p', 'l'] {
                let key = KeyEvent::new(KeyCode::Char(letter), modifiers);
                let effects = run(layer.handle_key(&key, &store), &mut store);
                assert!(effects.is_empty(), "{modifiers:?}+{letter}: {effects:?}");
                assert!(store.overlay.top().is_some());
            }
        }
    }

    #[test]
    fn markdown_links_escape_brackets_and_parentheses() {
        assert_eq!(
            markdown_link("a [b]", "https://x.test/a_(b)"),
            "[a \\[b\\]](https://x.test/a_%28b%29)"
        );
    }

    #[test]
    fn an_empty_list_says_so_and_escape_closes() {
        let mut store = Store::new();
        let id = store.overlay.push(crate::store::OverlayKind::Links);
        let mut layer = LinksLayer::new(id);
        let buf = draw(&layer, &store, &[], 60);
        assert!(text(&buf).contains("No links yet"));
        let effects = run(layer.handle_key(&press(KeyCode::Enter), &store), &mut store);
        assert!(effects.is_empty());
        run(layer.handle_key(&press(KeyCode::Esc), &store), &mut store);
        assert!(store.overlay.top().is_none());
    }

    #[test]
    fn a_double_click_opens_and_a_click_only_selects() {
        let mut store = Store::new();
        let id = store.overlay.push(crate::store::OverlayKind::Links);
        let mut layer = LinksLayer::new(id);
        draw(&layer, &store, &LINKS, 80);
        let target = Target::ListRow {
            layer: id,
            index: 2,
        };
        let pos = Position::new(5, 5);
        let click = layer.handle_pointer(
            &PointerEvent::Click {
                target: target.clone(),
                pos,
            },
            &store,
        );
        assert!(run(click, &mut store).is_empty());
        let double = layer.handle_pointer(&PointerEvent::DoubleClick { target, pos }, &store);
        let effects = run(double, &mut store);
        assert!(matches!(
            effects.as_slice(),
            [Effect::Send(ClientFrame::Open { target, .. })] if target == "https://example.com/old"
        ));
    }

    #[test]
    fn rows_fit_narrow_widths_and_wide_characters() {
        let store = Store::new();
        let layer = LinksLayer::new(1);
        for width in [24u16, 40, 100] {
            let buf = draw(
                &layer,
                &store,
                &[(1, "https://例え.jp/とても/長い/パス/とても/長い/パス")],
                width,
            );
            for line in text(&buf).lines() {
                assert!(str_width(line) <= usize::from(width), "{width}: {line:?}");
            }
        }
    }
}
