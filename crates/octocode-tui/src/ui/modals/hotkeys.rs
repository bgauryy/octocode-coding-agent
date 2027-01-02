//! The hotkeys table (`/hotkeys`, `?` on an empty editor): the shortcuts the editor and the application answer,
//! in sections Navigation, Editing, Fullscreen, Sessions and Other, with the keys in force (defaults or the host's
//! `keybindings`, printed as hints print them). A row whose actions have no key is left out; so is a section left
//! empty. Arrow keys scroll; Esc or Enter closes.
//!
//! The Fullscreen section always
//! shows: the Rust UI is the fullscreen UI.

use ratatui::text::{Line, Span};

use crate::keymap::cmd;
use crate::store::{Action, Store};
use crate::text::{WrapOptions, line_width, str_width, wrap_line};
use crate::theme::Token;
use crate::ui::component::{Ctx, Hint};
use crate::ui::design::space;

use super::picker::{Entry, PickSource, hint, inner_width, key_text, move_key};

/// Columns the picker's row cursor takes.
const ROW_CURSOR: usize = 2;

/// One row of the table in `width` columns: the keys wrap in their own column, the action beside them, so no key and
/// no word is cut.
fn row_lines(
    keys: Span<'static>,
    action: Span<'static>,
    column: usize,
    width: usize,
) -> Vec<Line<'static>> {
    let wrap = |span: Span<'static>, room: usize| {
        let room = u16::try_from(room.max(1)).unwrap_or(u16::MAX);
        wrap_line(&Line::from(span), room, &WrapOptions::default())
    };
    let keys = wrap(keys, column);
    let actions = wrap(action, width.saturating_sub(column + space::GAP));
    (0..keys.len().max(actions.len()))
        .map(|index| {
            let mut line = keys.get(index).cloned().unwrap_or_default();
            if let Some(action) = actions.get(index) {
                let pad = column.saturating_sub(line_width(&line)) + space::GAP;
                line.spans.push(Span::raw(" ".repeat(pad)));
                line.spans.extend(action.spans.iter().cloned());
            }
            line
        })
        .collect()
}

/// One row of the table: the actions whose keys share it, or a literal key text (`/`, `!`), and what they do.
enum Keys {
    Actions(&'static [&'static str]),
    Text(&'static str),
}

type Row = (Keys, &'static str);

fn sections(platform: Option<&str>) -> Vec<(&'static str, Vec<Row>)> {
    use Keys::{Actions, Text};
    let new_line = if platform == Some("win32") {
        "New line (ctrl+enter on Windows Terminal)"
    } else {
        "New line"
    };
    vec![
        (
            "Navigation",
            vec![
                (
                    Actions(&[
                        cmd::CURSOR_UP,
                        cmd::CURSOR_DOWN,
                        cmd::CURSOR_LEFT,
                        cmd::CURSOR_RIGHT,
                    ]),
                    "Move cursor / browse history (up from the start of the first line)",
                ),
                (Actions(&[cmd::WORD_LEFT, cmd::WORD_RIGHT]), "Move by word"),
                (Actions(&[cmd::LINE_START]), "Start of line"),
                (Actions(&[cmd::LINE_END]), "End of line"),
                (Actions(&[cmd::JUMP_FORWARD]), "Jump forward to character"),
                (Actions(&[cmd::JUMP_BACKWARD]), "Jump backward to character"),
                (
                    Actions(&[cmd::EDITOR_PAGE_UP, cmd::EDITOR_PAGE_DOWN]),
                    "Scroll by page",
                ),
            ],
        ),
        (
            "Editing",
            vec![
                (Actions(&[cmd::SUBMIT]), "Send message"),
                (Actions(&[cmd::NEW_LINE]), new_line),
                (Actions(&[cmd::DELETE_WORD_BACK]), "Delete word backwards"),
                (Actions(&[cmd::DELETE_WORD_FORWARD]), "Delete word forwards"),
                (
                    Actions(&[cmd::DELETE_TO_LINE_START]),
                    "Delete to start of line",
                ),
                (Actions(&[cmd::DELETE_TO_LINE_END]), "Delete to end of line"),
                (
                    Actions(&[cmd::YANK]),
                    "Paste the most-recently-deleted text",
                ),
                (
                    Actions(&[cmd::YANK_POP]),
                    "Cycle through the deleted text after pasting",
                ),
                (Actions(&[cmd::UNDO]), "Undo"),
            ],
        ),
        (
            "Fullscreen",
            vec![
                (
                    Actions(&[cmd::PAGE_UP, cmd::PAGE_DOWN]),
                    "Scroll the transcript by page",
                ),
                (
                    Actions(&[cmd::HALF_PAGE_UP, cmd::HALF_PAGE_DOWN]),
                    "Scroll the transcript by half a page",
                ),
                (
                    Actions(&[cmd::LINE_UP, cmd::LINE_DOWN]),
                    "Scroll the transcript by line",
                ),
                (
                    Actions(&[cmd::TOP, cmd::BOTTOM]),
                    "Transcript start / end (follows new output)",
                ),
                (
                    Actions(&[cmd::PREVIOUS_PROMPT]),
                    "Jump to the previous marked message",
                ),
                (
                    Actions(&[cmd::NEXT_PROMPT]),
                    "Jump to the next marked message",
                ),
                (
                    Actions(&[cmd::SEARCH]),
                    "Search the transcript (also `/find`)",
                ),
                (
                    Actions(&[cmd::TOGGLE_MOUSE]),
                    "Hand the mouse to the terminal's selection, or take it back",
                ),
            ],
        ),
        (
            "Sessions",
            vec![
                (Actions(&[cmd::SESSION_NEW]), "Start a new session (`/new`)"),
                (
                    Actions(&[cmd::SESSION_TREE]),
                    "Open the session tree (`/tree`)",
                ),
                (Actions(&[cmd::SESSION_FORK]), "Fork the session (`/fork`)"),
                (
                    Actions(&[cmd::SESSION_RESUME]),
                    "Resume a session (`/resume`)",
                ),
                (
                    Actions(&[cmd::LOAD_EARLIER]),
                    "Load earlier transcript entries",
                ),
            ],
        ),
        (
            "Other",
            vec![
                (
                    Actions(&[cmd::TAB]),
                    "Path completion / accept autocomplete",
                ),
                (
                    Actions(&[cmd::INTERRUPT]),
                    "Cancel autocomplete / interrupt the run",
                ),
                (Actions(&[cmd::CLEAR]), "Clear draft, else interrupt"),
                (Actions(&[cmd::EXIT]), "Exit (when editor is empty)"),
                (Actions(&[cmd::SUSPEND]), "Suspend to background"),
                (
                    Actions(&[cmd::PERMISSION_CYCLE]),
                    "Cycle the permission mode",
                ),
                (Actions(&[cmd::THINKING_CYCLE]), "Cycle thinking level"),
                (
                    Actions(&[cmd::MODEL_CYCLE_FORWARD, cmd::MODEL_CYCLE_BACKWARD]),
                    "Cycle models",
                ),
                (Actions(&[cmd::MODEL_SELECT]), "Open model selector"),
                (
                    Actions(&[cmd::TOOLS_EXPAND]),
                    "Toggle tool output and long response expansion",
                ),
                (
                    Actions(&[cmd::THINKING_TOGGLE]),
                    "Toggle thinking block visibility",
                ),
                (
                    Actions(&[cmd::EDITOR_EXTERNAL]),
                    "Edit message in external editor",
                ),
                (
                    Actions(&[cmd::MESSAGE_COPY]),
                    "Copy selection or last assistant message",
                ),
                (
                    Actions(&[cmd::MESSAGE_FOLLOW_UP]),
                    "Queue follow-up message",
                ),
                (
                    Actions(&[cmd::MESSAGE_DEQUEUE]),
                    "Restore the last queued message (`/queue` manages all)",
                ),
                (
                    Actions(&[cmd::PASTE_IMAGE]),
                    "Paste files on macOS, images, or text from clipboard",
                ),
                (Text("/"), "Slash commands"),
                (Text("!"), "Run bash command"),
                (Text("!!"), "Run bash command (excluded from context)"),
            ],
        ),
    ]
}

/// The rows the table shows: `(section, keys text, action)`, unbound rows and empty sections left out.
pub fn table(store: &Store) -> Vec<(&'static str, String, &'static str)> {
    let platform = store.session.meta.platform.as_deref();
    let mut out = Vec::new();
    for (title, rows) in sections(platform) {
        for (keys, action) in rows {
            let text = match keys {
                Keys::Text(text) => text.to_string(),
                Keys::Actions(actions) => actions
                    .iter()
                    .filter(|command| !store.keymap.keys(command).is_empty())
                    .map(|command| store.keymap.shortcut_text(command))
                    .collect::<Vec<_>>()
                    .join(" / "),
            };
            if !text.is_empty() {
                out.push((title, text, action));
            }
        }
    }
    out
}

pub struct HotkeysSource;

impl PickSource for HotkeysSource {
    fn title(&self, _store: &Store) -> String {
        "Keyboard Shortcuts".to_string()
    }

    fn placeholder(&self) -> Option<&'static str> {
        Some("filter shortcuts")
    }

    fn stamp(&self, store: &Store) -> Option<u64> {
        use std::hash::{Hash, Hasher};
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        store.session.meta.platform.hash(&mut hasher);
        (std::sync::Arc::as_ptr(&store.keymap) as usize).hash(&mut hasher);
        store.app.cols.hash(&mut hasher);
        Some(hasher.finish())
    }

    fn entries(&self, ctx: &Ctx<'_>, query: &str) -> Option<Vec<Entry>> {
        let tokens: Vec<String> = query.split_whitespace().map(str::to_lowercase).collect();
        let rows: Vec<_> = table(ctx.store)
            .into_iter()
            .filter(|(section, keys, action)| {
                tokens.is_empty() || {
                    let section = section.to_lowercase();
                    let keys = keys.to_lowercase();
                    let action = action.to_lowercase();
                    tokens.iter().all(|token| {
                        keys.contains(token) || action.contains(token) || section.contains(token)
                    })
                }
            })
            .collect();
        let (max_col, width) = if ctx.store.app.cols > 0 {
            let inner = inner_width(ctx.store.app.cols);
            ((inner / 2).clamp(14, 40), inner.saturating_sub(ROW_CURSOR))
        } else {
            (40, usize::from(u16::MAX))
        };
        let column = rows
            .iter()
            .map(|(_, keys, _)| str_width(keys))
            .max()
            .unwrap_or(0)
            .clamp(6, max_col);
        let mut last: Option<&str> = None;
        let mut entries = Vec::with_capacity(rows.len());
        for (index, (section, keys, action)) in rows.iter().enumerate() {
            let heading = (last != Some(*section))
                .then(|| Line::from(Span::styled(*section, ctx.theme.bold(Token::Accent))));
            last = Some(*section);
            entries.push(Entry {
                heading,
                id: index,
                lines: row_lines(
                    Span::styled(keys.clone(), ctx.theme.style(Token::Accent)),
                    Span::styled((*action).to_string(), ctx.theme.style(Token::Text)),
                    column,
                    width,
                ),
                accent: Vec::new(),
                anchor: 0,
            });
        }
        Some(entries)
    }

    fn empty(&self, _store: &Store, query: &str) -> (String, Option<String>) {
        if !query.trim().is_empty() {
            return (format!("No shortcuts match \"{}\"", query.trim()), None);
        }
        ("No shortcuts are bound".to_string(), None)
    }

    fn confirm(&mut self, _id: usize, _store: &Store) -> Vec<Action> {
        Vec::new()
    }

    fn closes_on_confirm(&self) -> bool {
        true
    }

    fn sticky_headings(&self) -> bool {
        true
    }

    fn hints(&self, store: &Store, _has_rows: bool, query: &str) -> Vec<Hint> {
        // With a filter typed the cancel key only clears it, so the two keys part.
        if !query.is_empty() {
            return vec![
                hint(move_key(store), "scroll", 2),
                hint(key_text(store, cmd::SELECT_CONFIRM), "close", 1),
                hint(key_text(store, cmd::SELECT_CANCEL), "clear", 0),
            ];
        }
        vec![
            hint(move_key(store), "scroll", 1),
            hint(
                format!(
                    "{}/{}",
                    key_text(store, cmd::SELECT_CONFIRM),
                    key_text(store, cmd::SELECT_CANCEL)
                ),
                "close",
                0,
            ),
        ]
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use super::super::picker::PickerLayer;
    use super::super::picker::testing::{draw, screen};
    use super::*;
    use crate::keymap::Keymap;
    use crate::ui::component::Layer;

    fn layer(store: &Store) -> PickerLayer<HotkeysSource> {
        let mut layer = PickerLayer::new(4, HotkeysSource);
        layer.sync(store);
        layer
    }

    #[test]
    fn sections_follow_the_node_table_and_show_the_keys_in_force() {
        let store = Store::new();
        let rows = table(&store);
        let sections: Vec<&str> =
            rows.iter()
                .map(|(section, _, _)| *section)
                .fold(Vec::new(), |mut seen, section| {
                    if !seen.contains(&section) {
                        seen.push(section);
                    }
                    seen
                });
        assert_eq!(sections.first(), Some(&"Navigation"));
        assert_eq!(sections.last(), Some(&"Other"));
        assert!(sections.contains(&"Fullscreen"), "{sections:?}");
        assert!(
            rows.iter()
                .any(|(_, keys, action)| keys == "enter" && *action == "Send message"),
            "{rows:?}"
        );
    }

    #[test]
    fn unbound_rows_are_hidden_and_overrides_win() {
        let mut store = Store::new();
        let mut overrides = BTreeMap::new();
        overrides.insert(cmd::SESSION_NEW.to_string(), vec!["ctrl+n".to_string()]);
        overrides.insert(cmd::UNDO.to_string(), Vec::new());
        store.keymap = Keymap::for_host(Some("linux"), &overrides).into();
        let rows = table(&store);
        assert!(
            rows.iter()
                .any(|(_, keys, action)| keys == "ctrl+n" && action.starts_with("Start a new"))
        );
        assert!(!rows.iter().any(|(_, _, action)| *action == "Undo"));
        assert!(
            !rows
                .iter()
                .any(|(_, _, action)| action.starts_with("Open the session tree"))
        );
    }

    #[test]
    fn no_key_and_no_action_is_cut() {
        let mut store = Store::new();
        store.app.cols = 60;
        let theme = crate::theme::Theme::default();
        let ctx = Ctx::new(&store, &theme, std::time::Instant::now(), 0.0);
        let entries = HotkeysSource.entries(&ctx, "").unwrap();
        let squash = |text: &str| text.split_whitespace().collect::<String>();
        for (entry, (_, keys, action)) in entries.iter().zip(table(&store)) {
            assert!(
                entry
                    .lines
                    .iter()
                    .all(|line| line_width(line) + ROW_CURSOR <= inner_width(60)),
                "{entry:?}"
            );
            let mut shown: Vec<char> = entry
                .lines
                .iter()
                .flat_map(|line| squash(&line.to_string()).chars().collect::<Vec<_>>())
                .collect();
            let mut whole: Vec<char> = squash(&format!("{keys}{action}")).chars().collect();
            shown.sort_unstable();
            whole.sort_unstable();
            assert_eq!(shown, whole, "{keys}: {action}");
        }
    }

    #[test]
    fn renders_headings_and_survives_narrow_widths() {
        let store = Store::new();
        let layer = layer(&store);
        let (rows, _) = draw(&layer, &store, 100, 30);
        let text = screen(&rows);
        assert!(text.contains("Navigation"), "{text}");
        assert!(text.contains("Send message"), "{text}");
        for width in [24u16, 40] {
            let (rows, _) = draw(&layer, &store, width, 20);
            assert!(rows.iter().all(|row| str_width(row) <= usize::from(width)));
        }
    }

    #[test]
    fn ctrl_c_copy_enter_closes_type_to_filter_and_responsive_column() {
        use super::super::picker::testing::typed;
        use crate::store::OverlayAction;
        use crate::ui::component::KeyOutcome;
        use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers};

        let mut store = Store::new();
        store.app.cols = 60;
        let rows = table(&store);
        assert!(
            rows.iter()
                .any(|(_, keys, action)| keys == "ctrl+c"
                    && *action == "Clear draft, else interrupt"),
            "{rows:?}"
        );

        let mut layer = layer(&store);
        // Type-to-filter narrows rows; Esc clears query first, then second Esc closes.
        typed(&mut layer, &store, "undo");
        let (drawn, _) = draw(&layer, &store, 60, 20);
        let text = screen(&drawn);
        assert!(text.contains("Undo"), "{text}");
        assert!(!text.contains("Move by word"), "{text}");
        assert!(text.contains("esc/ctrl+c clear"), "{text}");

        let esc = KeyEvent::new(KeyCode::Esc, KeyModifiers::NONE);
        assert_eq!(layer.handle_key(&esc, &store), KeyOutcome::consumed());
        let (after_clear, _) = draw(&layer, &store, 60, 20);
        assert!(screen(&after_clear).contains("Move by word"));

        // Enter closes the modal.
        let enter = KeyEvent::new(KeyCode::Enter, KeyModifiers::NONE);
        assert_eq!(
            layer.handle_key(&enter, &store),
            KeyOutcome::Consumed(vec![Action::Overlay(OverlayAction::Close(4))])
        );
    }
}
