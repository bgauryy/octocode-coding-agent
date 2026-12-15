//! The theme picker: themes from `themes.list`, the current one marked `✓`, the `system` theme first with
//! its description, then the `automatic` row; moving the cursor previews the theme (`theme.set{preview: true}`,
//! nothing saved), Enter saves it (`theme.set`), Esc restores the theme that was current when the picker opened. The
//! host answers each change with `host.meta` carrying the resolved colours.
//!
//! `automatic` opens the light/dark pair (`Automatic Theme`: `Light theme`, `Dark theme`, `Apply`, `Change mode`),
//! which the picker opens on when the setting already names a pair (`themes.list.auto`). Each half picks from the
//! themes with a preview; Esc there goes back to the pair. `Apply` saves the pair (`theme.set{name, auto}`, `name`
//! being the half for the terminal's appearance now); `Change mode` goes back to one theme.

use ratatui::crossterm::event::KeyEvent;
use ratatui::text::{Line, Span};

use crate::keymap::cmd;
use crate::protocol::{ProbedAppearance, ThemePair};
use crate::store::{Action, Outgoing, Store};
use crate::text::{str_width, truncate};
use crate::theme::{Token, glyphs};
use crate::ui::component::{Ctx, Hint};

use super::picker::{Entry, PickSource, Select, hint, is_cancel, key_text, move_hint, plain};

/// The `automatic` row's id among the theme rows (a theme row's id is its index in `themes.list`).
const AUTOMATIC: usize = usize::MAX;
/// The theme built from the terminal's colours (`SYSTEM_THEME_NAME`).
const SYSTEM: &str = "system";

/// The rows of the pair (`showAutomaticMenu`), by id.
const LIGHT_ROW: usize = 0;
const DARK_ROW: usize = 1;
const APPLY_ROW: usize = 2;
const SINGLE_ROW: usize = 3;

/// Which list the picker shows.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum View {
    /// One theme for both appearances, with the `automatic` row.
    Single,
    /// The light/dark pair.
    Automatic,
    /// Picking the pair's light half.
    Light,
    /// Picking the pair's dark half.
    Dark,
}

#[derive(Default)]
pub struct ThemeSource {
    /// Set once the cursor moved, so cancelling knows a preview is on screen.
    previewing: bool,
    /// `None` until the person changes the view: the pair when the setting names one, else one theme.
    view: Option<View>,
    /// The pair being edited; `None` until a half changes (`defaultAutomaticThemes`).
    pair: Option<ThemePair>,
    /// Whether the last confirm saved (and closes the picker).
    saved: bool,
    select: Option<Select>,
}

fn name_of(store: &Store, id: usize) -> Option<String> {
    store
        .overlay
        .data
        .themes
        .as_ref()
        .and_then(|themes| themes.themes.get(id))
        .map(|theme| theme.name.clone())
}

fn names(store: &Store) -> Vec<&str> {
    store
        .overlay
        .data
        .themes
        .as_ref()
        .map(|themes| {
            themes
                .themes
                .iter()
                .map(|theme| theme.name.as_str())
                .collect()
        })
        .unwrap_or_default()
}

/// The theme with `name`'s id.
fn id_of(store: &Store, name: &str) -> Option<usize> {
    names(store).iter().position(|known| *known == name)
}

fn preview(name: String) -> Action {
    Action::Send(Outgoing::ThemeSet {
        name,
        preview: true,
    })
}

impl ThemeSource {
    fn view(&self, store: &Store) -> View {
        self.view.unwrap_or_else(|| {
            let auto = store
                .overlay
                .data
                .themes
                .as_ref()
                .and_then(|themes| themes.auto.as_ref());
            if auto.is_some() {
                View::Automatic
            } else {
                View::Single
            }
        })
    }

    /// The pair: the one being edited, else the setting's, else the current theme for both halves (or `system`, or
    /// the first theme; `defaultAutomaticThemes`).
    fn pair(&self, store: &Store) -> ThemePair {
        if let Some(pair) = &self.pair {
            return pair.clone();
        }
        let Some(themes) = store.overlay.data.themes.as_ref() else {
            return ThemePair::default();
        };
        if let Some(auto) = &themes.auto {
            return auto.clone();
        }
        let known = names(store);
        let name = [themes.current.as_str(), SYSTEM]
            .into_iter()
            .find(|name| !name.contains('/') && known.contains(name))
            .or_else(|| known.first().copied())
            .unwrap_or_default()
            .to_string();
        ThemePair {
            light_theme: name.clone(),
            dark_theme: name,
        }
    }

    /// The pair's theme for the terminal's appearance now (`getActiveAutomaticTheme`).
    fn active(&self, store: &Store) -> String {
        let pair = self.pair(store);
        if store.app.appearance == Some(ProbedAppearance::Light) {
            pair.light_theme
        } else {
            pair.dark_theme
        }
    }

    /// Previews `name` unless nothing was previewed yet and it is the theme on screen.
    fn preview_if_changed(&mut self, store: &Store, name: String) -> Vec<Action> {
        let current = store
            .overlay
            .data
            .themes
            .as_ref()
            .map(|themes| themes.current.as_str());
        if name.is_empty() || (!self.previewing && current == Some(name.as_str())) {
            return Vec::new();
        }
        self.previewing = true;
        vec![preview(name)]
    }

    fn show(&mut self, view: View, select: Option<usize>) {
        self.view = Some(view);
        self.select = Some(select.map_or(Select::First, Select::Id));
    }

    /// `label  value` rows of the pair, the label column as wide as the longest label.
    fn pair_rows(&self, ctx: &Ctx<'_>) -> Vec<Entry> {
        let pair = self.pair(ctx.store);
        let rows = [
            (LIGHT_ROW, "Light theme", plain(&pair.light_theme)),
            (DARK_ROW, "Dark theme", plain(&pair.dark_theme)),
            (APPLY_ROW, "Apply", "save and go back".to_string()),
            (
                SINGLE_ROW,
                "Change mode",
                "switch to single theme".to_string(),
            ),
        ];
        let column = rows
            .iter()
            .map(|(_, label, _)| str_width(label))
            .max()
            .unwrap_or(0);
        rows.into_iter()
            .map(|(id, label, value)| {
                let mut entry = Entry::new(
                    id,
                    Line::from(vec![
                        Span::styled(label, ctx.theme.style(Token::Text)),
                        Span::raw(" ".repeat(column - str_width(label) + 2)),
                        Span::styled(value, ctx.theme.style(Token::Muted)),
                    ]),
                );
                entry.accent = vec![(0, true), (2, false)];
                entry
            })
            .collect()
    }

    /// The theme rows (`themeItems`): `✓ name` for `marked`, `  name` for the rest, a description in a muted column;
    /// with `automatic`, the system theme first and the automatic row after it (`singleModeThemeItems`).
    fn theme_rows(ctx: &Ctx<'_>, marked: &str, automatic: bool) -> Vec<Entry> {
        let known = names(ctx.store);
        // `(id, mark, name, description)`.
        let mut rows: Vec<(usize, String, String, Option<&'static str>)> = known
            .iter()
            .enumerate()
            .map(|(id, name)| {
                let mark = if *name == marked {
                    format!("{} ", glyphs::set().state(&crate::protocol::UiState::Done))
                } else {
                    "  ".to_string()
                };
                let description =
                    (*name == SYSTEM).then_some("Theme created from your terminal's colors");
                (id, mark, plain(name), description)
            })
            .collect();
        if automatic {
            let system = rows.iter().position(|(id, ..)| known[*id] == SYSTEM);
            let at = match system {
                Some(position) => {
                    let row = rows.remove(position);
                    rows.insert(0, row);
                    1
                }
                None => 0,
            };
            rows.insert(
                at,
                (
                    AUTOMATIC,
                    "  ".to_string(),
                    "automatic".to_string(),
                    Some("Use separate themes for light and dark terminal appearance"),
                ),
            );
        }
        // The label column (`labelColumn`, 12 to 32 wide) holds the mark and the name.
        let column = rows
            .iter()
            .map(|(_, mark, name, _)| str_width(mark) + str_width(name))
            .max()
            .unwrap_or(0)
            .clamp(12, 32);
        rows.into_iter()
            .map(|(id, mark, name, description)| {
                let name = truncate(&name, column.saturating_sub(str_width(&mark))).into_owned();
                let used = str_width(&mark) + str_width(&name);
                let mut spans = vec![
                    Span::styled(mark, ctx.theme.style(Token::Accent)),
                    Span::styled(name, ctx.theme.style(Token::Text)),
                ];
                if let Some(description) = description {
                    spans.push(Span::raw(" ".repeat(column.saturating_sub(used) + 2)));
                    spans.push(Span::styled(description, ctx.theme.style(Token::Muted)));
                }
                Entry::new(id, Line::from(spans)).label(1)
            })
            .collect()
    }
}

impl PickSource for ThemeSource {
    fn title(&self, store: &Store) -> String {
        match self.view(store) {
            View::Single => "Theme",
            View::Automatic => "Automatic Theme",
            View::Light => "Light Theme",
            View::Dark => "Dark Theme",
        }
        .to_string()
    }

    fn header(&self, ctx: &Ctx<'_>) -> Vec<Line<'static>> {
        let lines: &[&'static str] = match self.view(ctx.store) {
            View::Single => &["Select a theme, or choose automatic to follow terminal appearance."],
            View::Automatic => &[
                "Choose themes for terminal light and dark appearance.",
                "Light/dark detection requires terminal support.",
            ],
            View::Light => &["Select the theme to use for light terminal appearance"],
            View::Dark => &["Select the theme to use for dark terminal appearance"],
        };
        lines
            .iter()
            .map(|line| Line::from(Span::styled(*line, ctx.theme.style(Token::Muted))))
            .collect()
    }

    fn placeholder(&self) -> Option<&'static str> {
        None
    }

    fn stamp(&self, store: &Store) -> Option<u64> {
        use std::hash::{Hash, Hasher};
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        let view_tag: u8 = match self.view {
            None => 0,
            Some(View::Single) => 1,
            Some(View::Automatic) => 2,
            Some(View::Light) => 3,
            Some(View::Dark) => 4,
        };
        view_tag.hash(&mut hasher);
        if let Some(pair) = &self.pair {
            true.hash(&mut hasher);
            pair.light_theme.hash(&mut hasher);
            pair.dark_theme.hash(&mut hasher);
        } else {
            false.hash(&mut hasher);
        }
        if let Some(themes) = &store.overlay.data.themes {
            true.hash(&mut hasher);
            themes.current.hash(&mut hasher);
            if let Some(auto) = &themes.auto {
                true.hash(&mut hasher);
                auto.light_theme.hash(&mut hasher);
                auto.dark_theme.hash(&mut hasher);
            } else {
                false.hash(&mut hasher);
            }
            themes.themes.len().hash(&mut hasher);
            for theme in &themes.themes {
                theme.name.hash(&mut hasher);
            }
        } else {
            false.hash(&mut hasher);
        }
        Some(hasher.finish())
    }

    fn entries(&self, ctx: &Ctx<'_>, _query: &str) -> Option<Vec<Entry>> {
        let themes = ctx.store.overlay.data.themes.as_ref()?;
        let pair = self.pair(ctx.store);
        Some(match self.view(ctx.store) {
            View::Single => Self::theme_rows(ctx, &themes.current, true),
            View::Automatic => self.pair_rows(ctx),
            View::Light => Self::theme_rows(ctx, &pair.light_theme, false),
            View::Dark => Self::theme_rows(ctx, &pair.dark_theme, false),
        })
    }

    fn detail(&self, ctx: &Ctx<'_>, id: Option<usize>) -> Vec<Line<'static>> {
        // The pair's rows describe themselves under the list (`SettingsListView`).
        if self.view(ctx.store) != View::Automatic {
            return Vec::new();
        }
        let text = match id {
            Some(LIGHT_ROW) => "Theme to use in automatic mode when the terminal is light",
            Some(DARK_ROW) => "Theme to use in automatic mode when the terminal is dark",
            Some(APPLY_ROW) => "Save and go back",
            Some(SINGLE_ROW) => "Switch to one theme for light and dark",
            _ => return Vec::new(),
        };
        vec![
            Line::default(),
            Line::from(Span::styled(
                format!("  {text}"),
                ctx.theme.style(Token::Muted),
            )),
        ]
    }

    fn empty(&self, _store: &Store, _query: &str) -> (String, Option<String>) {
        ("No themes".to_string(), None)
    }

    fn confirm(&mut self, id: usize, store: &Store) -> Vec<Action> {
        self.saved = false;
        match self.view(store) {
            View::Single if id == AUTOMATIC => {
                let pair = self.pair(store);
                self.pair = Some(pair);
                self.show(View::Automatic, None);
                let active = self.active(store);
                self.preview_if_changed(store, active)
            }
            View::Single => {
                self.previewing = false;
                self.saved = true;
                name_of(store, id)
                    .map(|name| {
                        Action::Send(Outgoing::ThemeSet {
                            name,
                            preview: false,
                        })
                    })
                    .into_iter()
                    .collect()
            }
            View::Automatic => match id {
                LIGHT_ROW | DARK_ROW => {
                    let pair = self.pair(store);
                    let (view, half) = if id == LIGHT_ROW {
                        (View::Light, pair.light_theme.clone())
                    } else {
                        (View::Dark, pair.dark_theme.clone())
                    };
                    self.pair = Some(pair);
                    self.show(view, id_of(store, &half));
                    Vec::new()
                }
                APPLY_ROW => {
                    // A pair needs two themes (`ThemePairSchema`): with no themes listed there is nothing to save.
                    let pair = self.pair(store);
                    if pair.light_theme.is_empty() || pair.dark_theme.is_empty() {
                        return Vec::new();
                    }
                    self.previewing = false;
                    self.saved = true;
                    vec![Action::Send(Outgoing::ThemeSetPair {
                        name: self.active(store),
                        pair,
                    })]
                }
                _ => {
                    // One theme again: the pair's half for the terminal now (`single-mode`).
                    let active = self.active(store);
                    self.show(View::Single, id_of(store, &active));
                    self.preview_if_changed(store, active)
                }
            },
            View::Light | View::Dark => {
                let Some(name) = name_of(store, id) else {
                    return Vec::new();
                };
                let mut pair = self.pair(store);
                let row = if self.view(store) == View::Light {
                    pair.light_theme = name;
                    LIGHT_ROW
                } else {
                    pair.dark_theme = name;
                    DARK_ROW
                };
                self.pair = Some(pair);
                self.show(View::Automatic, Some(row));
                let active = self.active(store);
                self.preview_if_changed(store, active)
            }
        }
    }

    fn moved(&mut self, id: usize, store: &Store) -> (Vec<Action>, bool) {
        let name = match self.view(store) {
            View::Automatic => return (Vec::new(), false),
            View::Single if id == AUTOMATIC => self.active(store),
            _ => match name_of(store, id) {
                Some(name) => name,
                None => return (Vec::new(), false),
            },
        };
        let actions = self.preview_if_changed(store, name);
        let changed = !actions.is_empty();
        (actions, changed)
    }

    fn key(
        &mut self,
        key: &KeyEvent,
        store: &Store,
        _current: Option<usize>,
        _query: &str,
    ) -> Option<Vec<Action>> {
        // Esc while picking a half goes back to the pair and previews it (`createThemeSelect` cancel).
        let view = self.view(store);
        if !matches!(view, View::Light | View::Dark) || !is_cancel(store, key) {
            return None;
        }
        self.show(
            View::Automatic,
            Some(if view == View::Light {
                LIGHT_ROW
            } else {
                DARK_ROW
            }),
        );
        let active = self.active(store);
        Some(self.preview_if_changed(store, active))
    }

    fn take_select(&mut self) -> Option<Select> {
        self.select.take()
    }

    fn closes_on_confirm(&self) -> bool {
        self.saved
    }

    fn cancelled(&mut self, store: &Store) -> Vec<Action> {
        if !std::mem::take(&mut self.previewing) {
            return Vec::new();
        }
        store
            .overlay
            .data
            .themes
            .as_ref()
            .filter(|themes| !themes.current.is_empty())
            .map(|themes| preview(themes.current.clone()))
            .into_iter()
            .collect()
    }

    fn initial(&self, store: &Store, entries: &[Entry]) -> usize {
        if self.view(store) != View::Single {
            return 0;
        }
        let current = store
            .overlay
            .data
            .themes
            .as_ref()
            .map(|t| t.current.as_str());
        entries
            .iter()
            .position(|entry| name_of(store, entry.id).as_deref() == current)
            .unwrap_or(0)
    }

    fn hints(&self, store: &Store, has_rows: bool, _query: &str) -> Vec<Hint> {
        // `SelectSubmenu.hintKeys`: Enter's verb first, Esc's last.
        let back = hint(key_text(store, cmd::SELECT_CANCEL), "back", 0);
        if !has_rows {
            return vec![back];
        }
        vec![
            hint(key_text(store, cmd::SELECT_CONFIRM), "select", 1),
            move_hint(store, 5),
            back,
        ]
    }
}

#[cfg(test)]
mod tests {
    use ratatui::crossterm::event::KeyCode;

    use super::super::picker::PickerLayer;
    use super::super::picker::testing::{draw, key, screen};
    use super::*;
    use crate::protocol::{ThemeEntry, ThemeList};
    use crate::store::OverlayAction;
    use crate::ui::component::{KeyOutcome, Layer};

    fn store() -> Store {
        let mut store = Store::new();
        store.overlay.data.themes = Some(ThemeList {
            current: "dark".into(),
            themes: ["light", "dark", "solarized"]
                .into_iter()
                .map(|name| ThemeEntry {
                    name: name.into(),
                    path: None,
                    appearance: Some(if name == "light" { "light" } else { "dark" }.into()),
                })
                .collect(),
            auto: None,
        });
        store
    }

    fn layer(store: &Store) -> PickerLayer<ThemeSource> {
        let mut layer = PickerLayer::new(5, ThemeSource::default());
        layer.sync(store);
        layer
    }

    fn consumed(outcome: KeyOutcome) -> Vec<Action> {
        match outcome {
            KeyOutcome::Consumed(actions) => actions,
            KeyOutcome::Pass => panic!("not consumed"),
        }
    }

    #[test]
    fn starts_on_the_current_theme_without_previewing_it() {
        let store = store();
        let layer = layer(&store);
        // Rows: automatic, light, dark, solarized.
        assert_eq!(layer.selected, 2);
        let (rows, _) = draw(&layer, &store, 60, 14);
        let text = screen(&rows);
        assert!(text.contains("› ✓ dark"), "{text}");
        assert!(text.contains("  light"), "{text}");
        assert!(
            text.contains("enter select · ↑/↓ move · esc/ctrl+c back"),
            "{text}"
        );
    }

    #[test]
    fn a_click_previews_and_a_click_on_the_previewed_row_saves_it() {
        let store = store();
        let mut layer = layer(&store);
        // Rows: automatic, light, dark, solarized.
        let click = |index| crate::ui::pointer::PointerEvent::Click {
            target: crate::ui::interact::Target::ListRow { layer: 5, index },
            pos: ratatui::layout::Position::new(0, 0),
        };
        assert_eq!(
            consumed(layer.handle_pointer(&click(1), &store)),
            vec![Action::Send(Outgoing::ThemeSet {
                name: "light".into(),
                preview: true
            })]
        );
        assert_eq!(
            consumed(layer.handle_pointer(&click(1), &store)),
            vec![
                Action::Send(Outgoing::ThemeSet {
                    name: "light".into(),
                    preview: false
                }),
                Action::Overlay(OverlayAction::Close(5)),
            ]
        );
    }

    #[test]
    fn moving_previews_and_escape_restores_the_current_theme() {
        let store = store();
        let mut layer = layer(&store);
        let moved = consumed(layer.handle_key(&key(KeyCode::Down), &store));
        assert_eq!(
            moved,
            vec![Action::Send(Outgoing::ThemeSet {
                name: "solarized".into(),
                preview: true
            })]
        );
        let cancelled = consumed(layer.handle_key(&key(KeyCode::Esc), &store));
        assert_eq!(
            cancelled,
            vec![
                Action::Send(Outgoing::ThemeSet {
                    name: "dark".into(),
                    preview: true
                }),
                Action::Overlay(OverlayAction::Close(5)),
            ]
        );
    }

    #[test]
    fn enter_saves_the_highlighted_theme() {
        let store = store();
        let mut layer = layer(&store);
        consumed(layer.handle_key(&key(KeyCode::Up), &store));
        let done = consumed(layer.handle_key(&key(KeyCode::Enter), &store));
        assert_eq!(
            done[0],
            Action::Send(Outgoing::ThemeSet {
                name: "light".into(),
                preview: false
            })
        );
    }

    #[test]
    fn escape_without_a_preview_sends_nothing_but_the_close() {
        let store = store();
        let mut layer = layer(&store);
        let cancelled = consumed(layer.handle_key(&key(KeyCode::Esc), &store));
        assert_eq!(cancelled, vec![Action::Overlay(OverlayAction::Close(5))]);
    }

    #[test]
    fn the_system_theme_comes_first_with_its_description_then_the_automatic_row() {
        let mut store = store();
        if let Some(themes) = store.overlay.data.themes.as_mut() {
            themes.themes.push(ThemeEntry {
                name: "system".into(),
                path: None,
                appearance: None,
            });
        }
        let (rows, _) = draw(&layer(&store), &store, 100, 16);
        let text = screen(&rows);
        let row = |has: &str, lacks: &str| {
            rows.iter()
                .position(|row| row.contains(has) && !row.contains(lacks))
                .unwrap_or_else(|| panic!("{has}: {text}"))
        };
        // Rows in order: system (described), automatic (described), then the other themes.
        let system = row("Theme created from your terminal's colors", "\u{0}");
        let automatic = row(
            "Use separate themes for light and dark terminal appearance",
            "\u{0}",
        );
        assert!(rows[system].contains("system"), "{text}");
        assert!(rows[automatic].contains("automatic"), "{text}");
        assert!(
            system < automatic && automatic < row(" light", "Use separate"),
            "{text}"
        );
    }

    #[test]
    fn automatic_edits_the_light_and_dark_pair_and_apply_saves_it() {
        let mut store = store();
        store.app.appearance = Some(ProbedAppearance::Light);
        let mut layer = layer(&store);
        // `automatic` is the first row: moving onto it previews the pair's half for a light terminal.
        layer.handle_key(&key(KeyCode::Home), &store);
        let sent = consumed(layer.handle_key(&key(KeyCode::Enter), &store));
        assert!(
            sent.is_empty(),
            "both halves start as the current theme: {sent:?}"
        );
        let (rows, _) = draw(&layer, &store, 80, 16);
        let text = screen(&rows);
        assert!(text.contains("Automatic Theme"), "{text}");
        assert!(text.contains("Light theme  dark"), "{text}");
        assert!(text.contains("Dark theme   dark"), "{text}");
        // Light theme: pick `light`, which previews it (the terminal is light).
        consumed(layer.handle_key(&key(KeyCode::Enter), &store));
        let (rows, _) = draw(&layer, &store, 80, 16);
        assert!(screen(&rows).contains("Light Theme"), "{}", screen(&rows));
        let moved = consumed(layer.handle_key(&key(KeyCode::Up), &store));
        assert_eq!(moved, vec![preview("light".into())]);
        consumed(layer.handle_key(&key(KeyCode::Enter), &store));
        let (rows, _) = draw(&layer, &store, 80, 16);
        let text = screen(&rows);
        assert!(text.contains("Light theme  light"), "{text}");
        // Apply saves the pair, naming the half the terminal shows now.
        layer.handle_key(&key(KeyCode::Down), &store);
        layer.handle_key(&key(KeyCode::Down), &store);
        let done = consumed(layer.handle_key(&key(KeyCode::Enter), &store));
        assert_eq!(
            done,
            vec![
                Action::Send(Outgoing::ThemeSetPair {
                    name: "light".into(),
                    pair: ThemePair {
                        light_theme: "light".into(),
                        dark_theme: "dark".into()
                    }
                }),
                Action::Overlay(OverlayAction::Close(5)),
            ]
        );
    }

    #[test]
    fn with_no_themes_apply_saves_no_empty_pair() {
        let mut store = store();
        if let Some(themes) = store.overlay.data.themes.as_mut() {
            themes.themes.clear();
            themes.current.clear();
        }
        let mut layer = layer(&store);
        consumed(layer.handle_key(&key(KeyCode::Enter), &store));
        layer.handle_key(&key(KeyCode::Down), &store);
        layer.handle_key(&key(KeyCode::Down), &store);
        assert!(consumed(layer.handle_key(&key(KeyCode::Enter), &store)).is_empty());
    }

    #[test]
    fn esc_while_picking_a_half_goes_back_to_the_pair_and_a_saved_pair_opens_it() {
        let mut store = store();
        if let Some(themes) = store.overlay.data.themes.as_mut() {
            themes.auto = Some(ThemePair {
                light_theme: "light".into(),
                dark_theme: "solarized".into(),
            });
        }
        let mut layer = layer(&store);
        let (rows, _) = draw(&layer, &store, 80, 16);
        let text = screen(&rows);
        assert!(text.contains("Automatic Theme"), "{text}");
        assert!(text.contains("Dark theme   solarized"), "{text}");
        layer.handle_key(&key(KeyCode::Down), &store);
        consumed(layer.handle_key(&key(KeyCode::Enter), &store));
        let (rows, _) = draw(&layer, &store, 80, 16);
        assert!(screen(&rows).contains("› ✓ solarized"), "{}", screen(&rows));
        let back = consumed(layer.handle_key(&key(KeyCode::Esc), &store));
        assert!(
            !back.contains(&Action::Overlay(OverlayAction::Close(5))),
            "{back:?}"
        );
        let (rows, _) = draw(&layer, &store, 80, 16);
        assert!(
            screen(&rows).contains("Automatic Theme"),
            "{}",
            screen(&rows)
        );
        // Change mode: one theme again, the pair's half for the terminal now (dark: solarized).
        layer.handle_key(&key(KeyCode::End), &store);
        let sent = consumed(layer.handle_key(&key(KeyCode::Enter), &store));
        assert_eq!(sent, vec![preview("solarized".into())]);
        let (rows, _) = draw(&layer, &store, 80, 16);
        let text = screen(&rows);
        assert!(text.contains("automatic"), "{text}");
        assert!(text.contains("› "), "{text}");
    }
}
