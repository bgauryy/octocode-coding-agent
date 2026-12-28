//! The settings list (`/settings`): rows from `settings.list` as `label  value` (the label column is the
//! longest label, 8 to 36 columns; the value is muted, accent on the selected row), the highlighted row's description
//! below the list, typed search over labels. Enter or Space (with no query) changes the row: a boolean flips, a row
//! with `values` steps to the next value and wraps; the change is `settings.set{key, value}`, then the list is fetched
//! again. The picker stays open; a click only selects (`clickConfirms: false`).
//!
//!
//! A number or string row without `values` opens a one-line input in place of its value (Enter saves through
//! `settings.set`, Esc leaves the row as it was, a paste goes into it); an entry outside the row's bounds (`minimum`,
//! `maximum`, `integer`, `maxLength`) stays open with the reason under the list. Rows are grouped under their
//! section. Tab switches the file changes write between the user's (`global`) and this folder's (`project`), and
//! lists the rows as that file holds them. Not drawn:
//! submenus (the Theme row opens the theme picker over this list, locally; per-model thinking and
//! warnings need rows the catalog does not carry). A structured (`json`) row shows its JSON text read-only and names
//! `/settings set <key> <json>` (with `--local` for this folder's file) under its description.

use std::cell::{Cell, RefCell};

use ratatui::buffer::Buffer;
use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use serde_json::Value;

use crate::keymap::cmd;
use crate::protocol::SettingItem;
use crate::store::{Action, Outgoing, OverlayAction, OverlayKind, Store};
use crate::text::{WrapOptions, fuzzy, str_width, truncate, wrap_plain};
use crate::theme::Token;
use crate::ui::component::{Ctx, Hint};
use crate::ui::editor::line::{LineEvent, LineInput};
use crate::ui::{CursorRequest, ViewState};

use super::picker::{Entry, PickSource, hint, inner_width, key_text, move_hint, plain};

/// The value as a row prints it.
pub fn value_text(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// The value as a row shows it: a setting no file sets reads `(unset)`.
fn display_value(value: &Value) -> String {
    match value {
        Value::Null => "(unset)".to_string(),
        other => value_text(other),
    }
}

/// What a typed entry means for `item`: the value to save, or why the setting's schema refuses it (its bounds come
/// with the row: `minimum`, `maximum`, `integer`, `maxLength`; the host checks again when it saves).
fn parse_input(item: &SettingItem, text: &str) -> Result<Value, String> {
    // An empty entry clears the setting.
    if text.trim().is_empty() && (item.kind == "number" || text.is_empty()) {
        return Ok(Value::Null);
    }
    if item.kind != "number" {
        // The schema counts UTF-16 code units (`maxLength`).
        if let Some(max) = item.max_length
            && u64::try_from(text.encode_utf16().count()).unwrap_or(u64::MAX) > max
        {
            return Err(format!("Enter at most {max} characters."));
        }
        return Ok(Value::String(text.to_string()));
    }
    let number: f64 = text
        .trim()
        .parse()
        .ok()
        .filter(|number: &f64| number.is_finite())
        .ok_or_else(|| "Enter a number.".to_string())?;
    if item.integer && number.fract() != 0.0 {
        return Err("Enter a whole number.".to_string());
    }
    match (item.minimum, item.maximum) {
        (Some(low), Some(high)) if number < low || number > high => {
            Err(format!("Enter a number from {low} to {high}."))
        }
        (Some(low), None) if number < low => Err(format!("Enter a number of at least {low}.")),
        (None, Some(high)) if number > high => Err(format!("Enter a number of at most {high}.")),
        _ => Ok(Value::from(number)),
    }
}

/// The settings file a change writes (`SelectorScope`): the user's, or this folder's.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum Scope {
    #[default]
    Global,
    Project,
}

impl Scope {
    fn as_str(self) -> &'static str {
        match self {
            Self::Global => "global",
            Self::Project => "project",
        }
    }

    fn other(self) -> Self {
        match self {
            Self::Global => Self::Project,
            Self::Project => Self::Global,
        }
    }
}

/// The settings key of the theme; its row opens the theme picker.
const THEME_KEY: &str = "theme";

/// Whether Enter on `item` opens an input instead of changing the value in place.
fn is_input_row(item: &SettingItem) -> bool {
    item.values.is_empty() && matches!(item.kind.as_str(), "number" | "string")
}

/// The value a change moves `item` to; `None` when the row cannot change here.
pub fn next_value(item: &SettingItem) -> Option<Value> {
    if !item.values.is_empty() {
        let position = item
            .values
            .iter()
            .position(|value| value == &item.value)
            .map_or(0, |index| index + 1);
        return item.values.get(position % item.values.len()).cloned();
    }
    match item.kind.as_str() {
        "boolean" => Some(Value::Bool(!item.value.as_bool().unwrap_or(false))),
        _ => None,
    }
}

/// The row whose value is being typed.
struct Editing {
    id: usize,
    input: RefCell<LineInput>,
    error: Option<String>,
}

#[derive(Default)]
pub struct SettingsSource {
    editing: Option<Editing>,
    /// Where changes go; Tab switches it and lists the rows as that file holds them.
    scope: Scope,
    area_width: Cell<u16>,
    label_col: Cell<usize>,
}

fn items(store: &Store) -> Option<&[SettingItem]> {
    store.overlay.data.settings.as_deref()
}

impl SettingsSource {
    pub fn new(project_scope: bool) -> Self {
        Self {
            editing: None,
            scope: if project_scope {
                Scope::Project
            } else {
                Scope::Global
            },
            area_width: Cell::new(0),
            label_col: Cell::new(8),
        }
    }

    /// `settings.set` of `key` in the scope shown, then the rows again as that scope holds them. The user's file is
    /// the host's default, so the global scope sends the frames without one.
    fn save(&self, key: String, value: Value) -> Vec<Action> {
        match self.scope {
            Scope::Global => vec![
                Action::Send(Outgoing::SettingsSet { key, value }),
                Action::Send(Outgoing::SettingsList),
            ],
            Scope::Project => vec![
                Action::Send(Outgoing::SettingsSetAt {
                    key,
                    value,
                    scope: self.scope.as_str().to_string(),
                }),
                Action::Send(Outgoing::SettingsListAt {
                    scope: self.scope.as_str().to_string(),
                }),
            ],
        }
    }
}

impl PickSource for SettingsSource {
    fn render_width(&self, area_width: u16) {
        self.area_width.set(area_width);
    }

    fn title(&self, _store: &Store) -> String {
        "Settings".to_string()
    }

    fn header(&self, ctx: &Ctx<'_>) -> Vec<Line<'static>> {
        // `ConfigurationSelectorComponent.headerText`: the file a change writes, and the key that switches it.
        let tab = key_text(ctx.store, cmd::TAB);
        vec![Line::from(Span::styled(
            format!(
                "writes {} ({tab}: {})",
                self.scope.as_str(),
                self.scope.other().as_str()
            ),
            ctx.theme.style(Token::Muted),
        ))]
    }

    fn stamp(&self, store: &Store) -> Option<u64> {
        use std::hash::{Hash, Hasher};
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        self.scope.as_str().hash(&mut hasher);
        self.editing
            .as_ref()
            .map(|edit| (edit.id, edit.input.borrow().value().to_string()))
            .hash(&mut hasher);
        let settings = items(store);
        settings.is_some().hash(&mut hasher);
        if let Some(settings) = settings {
            settings.len().hash(&mut hasher);
            for item in settings {
                item.key.hash(&mut hasher);
                item.label.hash(&mut hasher);
                item.section.hash(&mut hasher);
                display_value(&item.value).hash(&mut hasher);
            }
        }
        Some(hasher.finish())
    }

    fn entries(&self, ctx: &Ctx<'_>, query: &str) -> Option<Vec<Entry>> {
        let settings = items(ctx.store)?;
        let labels: Vec<String> = settings.iter().map(|item| plain(&item.label)).collect();
        let order: Vec<usize> = fuzzy::rank(&labels, query, usize::MAX, false)
            .into_iter()
            .map(|hit| hit.index)
            .collect();
        let column = labels
            .iter()
            .map(|label| str_width(label))
            .max()
            .unwrap_or(0)
            .clamp(8, 36);
        self.label_col.set(column);
        // Rows of one section stay together, sections in order of their first row, rows without one first.
        let mut sections: Vec<Option<&str>> = Vec::new();
        for index in &order {
            let section = settings[*index].section.as_deref();
            if !sections.contains(&section) {
                sections.push(section);
            }
        }
        sections.sort_by_key(Option::is_some);
        let mut grouped: Vec<usize> = Vec::with_capacity(order.len());
        for section in &sections {
            grouped.extend(
                order
                    .iter()
                    .copied()
                    .filter(|index| settings[*index].section.as_deref() == *section),
            );
        }
        let mut last: Option<Option<&str>> = None;
        Some(
            grouped
                .into_iter()
                .map(|index| {
                    let item = &settings[index];
                    let head = truncate(&labels[index], column).into_owned();
                    let pad = column.saturating_sub(str_width(&head));
                    let value = match self.editing.as_ref().filter(|edit| edit.id == index) {
                        Some(edit) => edit.input.borrow().value().to_string(),
                        None => plain(&display_value(&item.value)),
                    };
                    let mut entry = Entry::new(
                        index,
                        Line::from(vec![
                            Span::styled(head, ctx.theme.style(Token::Text)),
                            Span::raw(" ".repeat(pad + 2)),
                            Span::styled(value, ctx.theme.style(Token::Muted)),
                        ]),
                    );
                    entry.accent = vec![(0, true), (2, false)];
                    let section = item.section.as_deref();
                    if query.is_empty() && section.is_some() && last != Some(section) {
                        entry.heading = section.map(|name| {
                            Line::from(Span::styled(plain(name), ctx.theme.bold(Token::Accent)))
                        });
                    }
                    last = Some(section);
                    entry
                })
                .collect(),
        )
    }

    fn detail(&self, ctx: &Ctx<'_>, id: Option<usize>) -> Vec<Line<'static>> {
        let Some(item) = id.and_then(|id| items(ctx.store)?.get(id)) else {
            return Vec::new();
        };
        let description = plain(&item.description);
        if let Some(error) = self
            .editing
            .as_ref()
            .filter(|edit| Some(edit.id) == id)
            .and_then(|edit| edit.error.as_deref())
        {
            return vec![
                Line::default(),
                Line::from(Span::styled(
                    format!("  {}", plain(error)),
                    ctx.theme.style(Token::Error),
                )),
            ];
        }
        // A structured value is edited by command: the row names it, at the file Tab chose.
        let edit = (item.kind == "json").then(|| {
            let local = if self.scope == Scope::Project {
                " --local"
            } else {
                ""
            };
            format!(
                "Read-only here: /settings set {} <json>{local}",
                plain(&item.key)
            )
        });
        if description.trim().is_empty() && edit.is_none() {
            return Vec::new();
        }
        // A blank line, then the description wrapped at the width less four, two columns in (`SettingsListView`).
        let cols = match self.area_width.get() {
            0 => ctx.store.app.cols,
            w => w,
        };
        let width = inner_width(cols).saturating_sub(4).max(1);
        let wrap = |text: &str| {
            wrap_plain(
                text,
                ctx.theme.style(Token::Muted),
                u16::try_from(width).unwrap_or(60),
                &WrapOptions::default(),
            )
        };
        let mut wrapped = if description.trim().is_empty() {
            Vec::new()
        } else {
            wrap(&description)
        };
        if let Some(edit) = edit {
            wrapped.extend(wrap(&edit));
        }
        let mut lines = vec![Line::default()];
        lines.extend(wrapped.into_iter().map(|line| {
            let mut spans = vec![Span::raw("  ")];
            spans.extend(line.spans);
            Line::from(spans)
        }));
        lines
    }

    fn empty(&self, _store: &Store, query: &str) -> (String, Option<String>) {
        if query.trim().is_empty() {
            ("No settings".to_string(), None)
        } else {
            (format!("No settings match \"{}\"", query.trim()), None)
        }
    }

    fn confirm(&mut self, id: usize, store: &Store) -> Vec<Action> {
        let Some(item) = items(store).and_then(|settings| settings.get(id)) else {
            return Vec::new();
        };
        // The Theme row is a submenu in Node: the picker opens over this list and saves through `theme.set`.
        if item.key == THEME_KEY {
            return vec![Action::Overlay(OverlayAction::Open(
                OverlayKind::ThemePicker,
            ))];
        }
        if is_input_row(item) {
            self.editing = Some(Editing {
                id,
                input: RefCell::new(LineInput::new("").with_value(&value_text(&item.value))),
                error: None,
            });
            return Vec::new();
        }
        let Some(next) = next_value(item) else {
            return Vec::new();
        };
        self.save(item.key.clone(), next)
    }

    fn key(
        &mut self,
        key: &KeyEvent,
        store: &Store,
        current: Option<usize>,
        query: &str,
    ) -> Option<Vec<Action>> {
        if let Some(edit) = self.editing.as_mut() {
            if key.kind == KeyEventKind::Release {
                return Some(Vec::new());
            }
            let event = edit.input.borrow_mut().handle_key(key, &store.keymap);
            match event {
                LineEvent::Cancel => {
                    self.editing = None;
                }
                LineEvent::Submit => {
                    let edit_id = edit.id;
                    let text = edit.input.borrow().value().to_string();
                    let item = items(store).and_then(|settings| settings.get(edit_id));
                    let parsed = item.map(|item| (item, parse_input(item, &text)));
                    match parsed {
                        Some((item, Ok(value))) => {
                            let key = item.key.clone();
                            self.editing = None;
                            return Some(self.save(key, value));
                        }
                        Some((_, Err(reason))) => edit.error = Some(reason),
                        None => self.editing = None,
                    }
                }
                LineEvent::Changed => {
                    edit.error = None;
                }
                LineEvent::Ignored => {}
            }
            return Some(Vec::new());
        }
        // Tab: the other settings file, listed as it holds its rows (`handleInput`). The search and the row stay.
        if store.keymap.is(cmd::TAB, key) {
            self.scope = self.scope.other();
            // The other file's rows replace the shown ones only when they arrive, so none are toggled under
            // the wrong header.
            return Some(vec![Action::Overlay(OverlayAction::FetchSettings {
                project: matches!(self.scope, Scope::Project),
            })]);
        }
        // Space changes the row only when nothing is typed; with a query it is part of the search.
        if query.is_empty()
            && key.kind != KeyEventKind::Release
            && key.code == KeyCode::Char(' ')
            && !key
                .modifiers
                .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT)
        {
            return Some(
                current
                    .map(|id| self.confirm(id, store))
                    .unwrap_or_default(),
            );
        }
        None
    }

    fn closes_on_confirm(&self) -> bool {
        false
    }

    fn click_confirms(&self) -> bool {
        false
    }

    fn editing(&self) -> bool {
        self.editing.is_some()
    }

    fn draw_edit(
        &self,
        ctx: &Ctx<'_>,
        selected_row: Option<Rect>,
        _footer: Rect,
        buf: &mut Buffer,
        view: &mut ViewState,
    ) {
        let (Some(edit), Some(row_rect)) = (self.editing.as_ref(), selected_row) else {
            return;
        };
        let offset = u16::try_from(2 + self.label_col.get() + 2).unwrap_or(0);
        if row_rect.width <= offset {
            return;
        }
        let value_rect = Rect {
            x: row_rect.x + offset,
            y: row_rect.y,
            width: row_rect.width - offset,
            height: 1,
        };
        for x in value_rect.x..value_rect.right() {
            buf[(x, value_rect.y)].set_symbol(" ");
        }
        crate::ui::list_row::fill_selected(ctx.theme, buf, value_rect);
        let hardware = ctx.focused && ctx.store.session.meta.settings.show_hardware_cursor;
        let pos =
            edit.input
                .borrow_mut()
                .render(ctx.theme, buf, value_rect, ctx.focused, !hardware);
        if ctx.focused {
            view.cursor = pos.map(|position| CursorRequest { position });
        }
    }

    fn paste(&mut self, text: &str) {
        if let Some(edit) = self.editing.as_mut() {
            let mut clean = String::new();
            super::picker::paste_into(&mut clean, text);
            edit.input.borrow_mut().handle_paste(&clean);
            edit.error = None;
        }
    }

    fn hints(&self, store: &Store, has_rows: bool, query: &str) -> Vec<Hint> {
        if self.editing.is_some() {
            return vec![
                hint(key_text(store, cmd::SELECT_CONFIRM), "save", 1),
                hint(key_text(store, cmd::SELECT_CANCEL), "cancel", 0),
            ];
        }
        let close = hint(key_text(store, cmd::SELECT_CANCEL), "close", 0);
        if !has_rows {
            return vec![close];
        }
        let enter = key_text(store, cmd::SELECT_CONFIRM);
        let change = if query.is_empty() {
            format!("{enter}/space")
        } else {
            enter
        };
        vec![hint(change, "change", 1), move_hint(store, 5), close]
    }
}

#[cfg(test)]
mod tests {
    use ratatui::crossterm::event::KeyCode;
    use serde_json::json;

    use super::super::picker::PickerLayer;
    use super::super::picker::testing::{draw, key, screen, typed};
    use super::*;
    use crate::ui::component::{KeyOutcome, Layer};

    fn item(
        key_name: &str,
        label: &str,
        kind: &str,
        value: Value,
        values: Vec<Value>,
    ) -> SettingItem {
        SettingItem {
            key: key_name.into(),
            label: label.into(),
            description: format!("About {label}"),
            kind: kind.into(),
            value,
            values,
            section: None,
            ..SettingItem::default()
        }
    }

    #[test]
    fn an_unset_value_reads_unset_and_an_empty_entry_clears_it() {
        let text = item(
            "defaultModel",
            "Default model",
            "string",
            Value::Null,
            vec![],
        );
        assert_eq!(display_value(&text.value), "(unset)");
        assert_eq!(value_text(&text.value), "");
        assert_eq!(parse_input(&text, ""), Ok(Value::Null));
        assert_eq!(parse_input(&text, "gpt"), Ok(json!("gpt")));
        let number = item("n", "N", "number", Value::Null, vec![]);
        assert_eq!(parse_input(&number, "  "), Ok(Value::Null));
        assert_eq!(parse_input(&number, "3"), Ok(json!(3.0)));
    }

    #[test]
    fn enter_on_an_unset_enum_picks_the_first_value() {
        let row = item(
            "defaultThinkingLevel",
            "Thinking",
            "enum",
            Value::Null,
            vec![json!("off"), json!("high")],
        );
        assert_eq!(next_value(&row), Some(json!("off")));
    }

    fn store() -> Store {
        let mut store = Store::new();
        store.overlay.data.settings = Some(vec![
            item(
                "steering",
                "Steering mode",
                "enum",
                json!("one-at-a-time"),
                vec![json!("one-at-a-time"), json!("all")],
            ),
            item(
                "hideThinking",
                "Hide thinking",
                "boolean",
                json!(false),
                Vec::new(),
            ),
            item("padding", "Editor padding", "number", json!(1), Vec::new()),
        ]);
        store
    }

    fn layer(store: &Store) -> PickerLayer<SettingsSource> {
        let mut layer = PickerLayer::new(6, SettingsSource::default());
        layer.sync(store);
        layer
    }

    fn actions(outcome: KeyOutcome) -> Vec<Action> {
        match outcome {
            KeyOutcome::Consumed(actions) => actions,
            KeyOutcome::Pass => panic!("not consumed"),
        }
    }

    #[test]
    fn rows_show_label_value_and_the_description_of_the_selected_one() {
        let store = store();
        let (rows, _) = draw(&layer(&store), &store, 80, 16);
        let text = screen(&rows);
        assert!(text.contains("Steering mode"), "{text}");
        assert!(text.contains("one-at-a-time"), "{text}");
        assert!(text.contains("About Steering mode"), "{text}");
    }

    #[test]
    fn the_theme_row_opens_the_theme_picker_instead_of_an_input_or_a_write() {
        let mut store = store();
        store.overlay.data.settings = Some(vec![item(
            "theme",
            "Theme",
            "string",
            json!("dark"),
            Vec::new(),
        )]);
        for press in [KeyCode::Enter, KeyCode::Char(' ')] {
            let mut layer = layer(&store);
            assert_eq!(
                actions(layer.handle_key(&key(press), &store)),
                vec![Action::Overlay(OverlayAction::Open(
                    OverlayKind::ThemePicker
                ))]
            );
        }
    }

    #[test]
    fn enter_cycles_an_enum_wraps_and_keeps_the_picker_open() {
        let store = store();
        let mut layer = layer(&store);
        let sent = actions(layer.handle_key(&key(KeyCode::Enter), &store));
        assert_eq!(
            sent,
            vec![
                Action::Send(Outgoing::SettingsSet {
                    key: "steering".into(),
                    value: json!("all")
                }),
                Action::Send(Outgoing::SettingsList),
            ]
        );
    }

    #[test]
    fn space_flips_a_boolean_but_types_into_the_query_once_a_query_exists() {
        let store = store();
        let mut layer = layer(&store);
        layer.handle_key(&key(KeyCode::Down), &store);
        let sent = actions(layer.handle_key(&key(KeyCode::Char(' ')), &store));
        assert_eq!(
            sent[0],
            Action::Send(Outgoing::SettingsSet {
                key: "hideThinking".into(),
                value: json!(true)
            })
        );
        typed(&mut layer, &store, "ed");
        let (rows, _) = draw(&layer, &store, 80, 14);
        let text = screen(&rows);
        assert!(
            text.contains("Editor padding") && !text.contains("Hide thinking"),
            "{text}"
        );
    }

    fn type_text(layer: &mut PickerLayer<SettingsSource>, store: &Store, text: &str) {
        for ch in text.chars() {
            layer.handle_key(&key(KeyCode::Char(ch)), store);
        }
    }

    #[test]
    fn a_number_row_opens_an_input_and_enter_saves_the_typed_number() {
        let store = store();
        let mut layer = layer(&store);
        layer.handle_key(&key(KeyCode::End), &store);
        assert!(actions(layer.handle_key(&key(KeyCode::Enter), &store)).is_empty());
        let (rows, view) = draw(&layer, &store, 80, 16);
        assert!(
            screen(&rows).contains("Editor padding  1"),
            "{}",
            screen(&rows)
        );
        assert!(view.cursor.is_some(), "inline edit owns the cursor");
        assert!(
            screen(&rows).contains("enter save · esc/ctrl+c cancel"),
            "{}",
            screen(&rows)
        );
        layer.handle_key(&key(KeyCode::Backspace), &store);
        type_text(&mut layer, &store, "12");
        let sent = actions(layer.handle_key(&key(KeyCode::Enter), &store));
        assert_eq!(
            sent,
            vec![
                Action::Send(Outgoing::SettingsSet {
                    key: "padding".into(),
                    value: json!(12.0)
                }),
                Action::Send(Outgoing::SettingsList),
            ]
        );
        // The input is closed: typing searches again.
        let (rows, _) = draw(&layer, &store, 80, 16);
        assert!(!screen(&rows).contains('▏'), "{}", screen(&rows));
    }

    #[test]
    fn a_text_that_is_not_a_number_stays_open_with_the_reason_and_esc_keeps_the_row() {
        let store = store();
        let mut layer = layer(&store);
        layer.handle_key(&key(KeyCode::End), &store);
        layer.handle_key(&key(KeyCode::Enter), &store);
        type_text(&mut layer, &store, "x");
        assert!(actions(layer.handle_key(&key(KeyCode::Enter), &store)).is_empty());
        let (rows, _) = draw(&layer, &store, 80, 16);
        assert!(
            screen(&rows).contains("Enter a number."),
            "{}",
            screen(&rows)
        );
        // Esc closes the input, not the picker.
        let outcome = layer.handle_key(&key(KeyCode::Esc), &store);
        assert!(matches!(outcome, KeyOutcome::Consumed(ref sent) if sent.is_empty()));
        let (rows, _) = draw(&layer, &store, 80, 16);
        assert!(
            screen(&rows).contains("Editor padding  1"),
            "{}",
            screen(&rows)
        );
        assert!(
            !screen(&rows).contains("Enter a number."),
            "{}",
            screen(&rows)
        );
    }

    #[test]
    fn a_string_row_saves_the_text_as_typed() {
        let mut store = store();
        store.overlay.data.settings = Some(vec![item(
            "name",
            "Display name",
            "string",
            json!("old"),
            Vec::new(),
        )]);
        let mut layer = layer(&store);
        layer.handle_key(&key(KeyCode::Enter), &store);
        type_text(&mut layer, &store, " new");
        let sent = actions(layer.handle_key(&key(KeyCode::Enter), &store));
        assert_eq!(
            sent[0],
            Action::Send(Outgoing::SettingsSet {
                key: "name".into(),
                value: json!("old new")
            })
        );
    }

    #[test]
    fn the_input_checks_the_bounds_the_row_carries_before_it_saves() {
        let mut store = store();
        let settings = store.overlay.data.settings.get_or_insert_with(Vec::new);
        settings[2].minimum = Some(0.0);
        settings[2].maximum = Some(8.0);
        settings[2].integer = true;
        let mut name = item("name", "Display name", "string", json!(""), Vec::new());
        name.max_length = Some(3);
        settings.push(name);
        let mut layer = layer(&store);
        let shown = |layer: &PickerLayer<SettingsSource>| screen(&draw(layer, &store, 80, 18).0);
        // `Editor padding`: a fraction, then a number past the maximum, are refused with the reason.
        layer.handle_key(&key(KeyCode::Down), &store);
        layer.handle_key(&key(KeyCode::Down), &store);
        layer.handle_key(&key(KeyCode::Enter), &store);
        layer.handle_key(&key(KeyCode::Backspace), &store);
        type_text(&mut layer, &store, "2.5");
        assert!(actions(layer.handle_key(&key(KeyCode::Enter), &store)).is_empty());
        assert!(
            shown(&layer).contains("Enter a whole number."),
            "{}",
            shown(&layer)
        );
        for _ in 0..3 {
            layer.handle_key(&key(KeyCode::Backspace), &store);
        }
        type_text(&mut layer, &store, "9");
        assert!(actions(layer.handle_key(&key(KeyCode::Enter), &store)).is_empty());
        assert!(
            shown(&layer).contains("Enter a number from 0 to 8."),
            "{}",
            shown(&layer)
        );
        layer.handle_key(&key(KeyCode::Backspace), &store);
        type_text(&mut layer, &store, "8");
        let sent = actions(layer.handle_key(&key(KeyCode::Enter), &store));
        assert_eq!(
            sent[0],
            Action::Send(Outgoing::SettingsSet {
                key: "padding".into(),
                value: json!(8.0)
            })
        );
        // A text longer than the schema's `maxLength` (UTF-16 code units) is refused.
        layer.handle_key(&key(KeyCode::End), &store);
        layer.handle_key(&key(KeyCode::Enter), &store);
        type_text(&mut layer, &store, "ab🙂");
        assert!(actions(layer.handle_key(&key(KeyCode::Enter), &store)).is_empty());
        assert!(
            shown(&layer).contains("Enter at most 3 characters."),
            "{}",
            shown(&layer)
        );
    }

    #[test]
    fn a_paste_goes_into_the_open_input_and_esc_closes_it_before_the_search() {
        let store = store();
        let mut layer = layer(&store);
        typed(&mut layer, &store, "padding");
        layer.handle_key(&key(KeyCode::Enter), &store);
        layer.handle_paste("4\n2", &store);
        assert_eq!(layer.query, "padding", "the paste is not search text");
        let (rows, view) = draw(&layer, &store, 80, 16);
        assert!(screen(&rows).contains("14 2"), "{}", screen(&rows));
        assert!(view.cursor.is_some());
        // Esc closes the input; the search stays until the next Esc.
        layer.handle_key(&key(KeyCode::Esc), &store);
        assert_eq!(layer.query, "padding");
        let (rows, _) = draw(&layer, &store, 80, 16);
        assert!(!screen(&rows).contains("enter save"), "{}", screen(&rows));
    }

    #[test]
    fn tab_switches_the_settings_file_that_is_listed_and_written() {
        let store = store();
        let mut layer = layer(&store);
        let shown = |layer: &PickerLayer<SettingsSource>| screen(&draw(layer, &store, 80, 18).0);
        assert!(
            shown(&layer).contains("writes global (tab: project)"),
            "{}",
            shown(&layer)
        );
        assert_eq!(
            actions(layer.handle_key(&key(KeyCode::Tab), &store)),
            vec![Action::Overlay(OverlayAction::FetchSettings {
                project: true
            })]
        );
        assert!(
            shown(&layer).contains("writes project (tab: global)"),
            "{}",
            shown(&layer)
        );
        // A change now writes the project file and lists it again.
        assert_eq!(
            actions(layer.handle_key(&key(KeyCode::Enter), &store)),
            vec![
                Action::Send(Outgoing::SettingsSetAt {
                    key: "steering".into(),
                    value: json!("all"),
                    scope: "project".into()
                }),
                Action::Send(Outgoing::SettingsListAt {
                    scope: "project".into()
                }),
            ]
        );
        assert_eq!(
            actions(layer.handle_key(&key(KeyCode::Tab), &store)),
            vec![Action::Overlay(OverlayAction::FetchSettings {
                project: false
            })]
        );
    }

    #[test]
    fn rows_are_grouped_under_their_section() {
        let mut store = store();
        let settings = store.overlay.data.settings.get_or_insert_with(Vec::new);
        settings[0].section = Some("retry".into());
        settings[1].section = Some("bash".into());
        let mut late = item("retryMax", "Retry limit", "number", json!(3), Vec::new());
        late.section = Some("retry".into());
        settings.push(late);
        let (rows, _) = draw(&layer(&store), &store, 80, 20);
        let text = screen(&rows);
        let at = |word: &str| text.find(word).unwrap_or_else(|| panic!("{word}: {text}"));
        // The unsectioned row first, then retry's two rows together, then bash.
        assert!(at("Editor padding") < at("retry"), "{text}");
        assert!(at("Steering mode") < at("Retry limit"), "{text}");
        assert!(at("Retry limit") < at("bash"), "{text}");
        assert!(at("bash") < at("Hide thinking"), "{text}");
    }

    #[test]
    fn a_click_only_selects_even_on_the_selected_row() {
        let store = store();
        let mut layer = layer(&store);
        let click = |index| crate::ui::pointer::PointerEvent::Click {
            target: crate::ui::interact::Target::ListRow { layer: 6, index },
            pos: ratatui::layout::Position::new(0, 0),
        };
        assert!(actions(layer.handle_pointer(&click(1), &store)).is_empty());
        assert!(actions(layer.handle_pointer(&click(1), &store)).is_empty());
        let double = crate::ui::pointer::PointerEvent::DoubleClick {
            target: crate::ui::interact::Target::ListRow { layer: 6, index: 1 },
            pos: ratatui::layout::Position::new(0, 0),
        };
        assert!(actions(layer.handle_pointer(&double, &store)).is_empty());
        assert_eq!(layer.selected, 1);
    }

    #[test]
    fn hints_and_values_follow_the_settings_list_view() {
        let store = store();
        let (rows, _) = draw(&layer(&store), &store, 80, 18);
        let text = screen(&rows);
        assert!(
            text.contains("enter/space change · ↑/↓ move · esc/ctrl+c close"),
            "{text}"
        );
        let theme = crate::theme::Theme::default();
        let ctx = Ctx::new(&store, &theme, std::time::Instant::now(), 0.0);
        let area = ratatui::layout::Rect::new(0, 0, 80, 18);
        let mut buf = ratatui::buffer::Buffer::empty(area);
        let mut view = crate::ui::ViewState::new();
        crate::ui::component::Component::render(&layer(&store), &ctx, area, &mut buf, &mut view);
        let cell = |word: &str| {
            let y = rows.iter().position(|row| row.contains(word)).expect(word);
            let byte = rows[y].find(word).expect(word);
            let x = u16::try_from(str_width(&rows[y][..byte])).unwrap_or(0);
            buf[(x, u16::try_from(y).unwrap_or(0))].fg
        };
        assert_eq!(
            cell("one-at-a-time"),
            theme.style(Token::Accent).fg.unwrap_or_default()
        );
        assert_eq!(
            cell("false"),
            theme.style(Token::Muted).fg.unwrap_or_default()
        );
    }

    /// A structured setting lists its JSON text and stays as it is: Enter changes nothing, and the row names the
    /// command that edits it, at the file Tab chose.
    #[test]
    fn a_json_row_shows_its_text_read_only_and_names_the_command_that_edits_it() {
        let mut store = Store::new();
        store.overlay.data.settings = Some(vec![item(
            "retry.fallbackModels",
            "Fallback models",
            "json",
            json!("[\"faux/a\",\"faux/b\"]"),
            Vec::new(),
        )]);
        let mut layer = layer(&store);
        let (rows, _) = draw(&layer, &store, 80, 16);
        let text = screen(&rows);
        assert!(text.contains(r#"["faux/a","faux/b"]"#), "{text}");
        assert!(
            text.contains("Read-only here: /settings set retry.fallbackModels <json>"),
            "{text}"
        );
        for press in [KeyCode::Enter, KeyCode::Char(' ')] {
            assert!(actions(layer.handle_key(&key(press), &store)).is_empty());
        }
        let (rows, _) = draw(&layer, &store, 80, 16);
        assert!(!screen(&rows).contains("save"), "no input opened");
        actions(layer.handle_key(&key(KeyCode::Tab), &store));
        let (rows, _) = draw(&layer, &store, 80, 16);
        assert!(
            screen(&rows).contains("/settings set retry.fallbackModels <json> --local"),
            "{}",
            screen(&rows)
        );
    }

    #[test]
    fn narrow_widths_stay_inside_the_frame() {
        let store = store();
        let (rows, _) = draw(&layer(&store), &store, 24, 14);
        assert!(rows.iter().all(|row| str_width(row) <= 24));
    }

    #[test]
    fn inline_edit_owns_single_cursor_and_deletes_zwj_emoji_as_one_grapheme() {
        let mut store = store();
        store.overlay.data.settings.as_mut().unwrap().push(item(
            "prompt",
            "Prompt label",
            "string",
            json!("old"),
            Vec::new(),
        ));
        let mut layer = layer(&store);
        typed(&mut layer, &store, "Prompt");
        let (rows_before, view_before) = draw(&layer, &store, 80, 16);
        let search_y = view_before.cursor.expect("search cursor").position.y;
        assert!(rows_before[usize::from(search_y)].contains("⌕ Prompt"));

        // Enter inline edit mode on the string setting row.
        layer.handle_key(&key(KeyCode::Enter), &store);
        layer.handle_key(
            &KeyEvent::new(KeyCode::Char('u'), KeyModifiers::CONTROL),
            &store,
        );
        layer.handle_paste("a👨‍👩‍👧‍👦", &store);
        let (rows_edit, view_edit) = draw(&layer, &store, 80, 16);
        let edit_cursor = view_edit.cursor.expect("inline edit cursor");
        assert!(
            edit_cursor.position.y > search_y,
            "view.cursor must move from search row ({search_y}) to edited field ({}); screen:\n{}",
            edit_cursor.position.y,
            screen(&rows_edit)
        );
        // One Backspace deletes the entire ZWJ family emoji grapheme, leaving only "a".
        layer.handle_key(&key(KeyCode::Backspace), &store);
        let sent = actions(layer.handle_key(&key(KeyCode::Enter), &store));
        assert_eq!(
            sent[0],
            Action::Send(Outgoing::SettingsSet {
                key: "prompt".into(),
                value: json!("a"),
            })
        );
    }
}
