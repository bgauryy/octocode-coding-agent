//! The thinking-level picker (`/effort`): the levels the current model accepts (from the snapshot's model,
//! else `rpc get_available_thinking_levels`), the current one marked with `✓`, the saved default marked with
//! `· default`, the level name in a 10-column label with its muted description (the level is not tinted; the
//! selected one is accent and bold), no search line. Enter sends `app setThinking` (`rpc set_thinking_level`,
//! on the RPC allowlist, when the host lacks the capability) for this chat; `ctrl+s` also saves the highlighted level
//! as the global default (plain `g` too, for terminals that swallow it), `p` as this project's default and `m` as the default of the current model.

use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyEventKind};
use ratatui::text::{Line, Span};

use crate::keymap::cmd;
use crate::protocol::{Capability, CommandBody, RpcCommand, ThinkingLevel};
use crate::store::{Action, Outgoing, OverlayAction, Store};
use crate::theme::Token;
use crate::ui::component::{Ctx, Hint};

use super::picker::{Entry, PickSource, hint, key_text, move_hint, plain, stamp_of};

pub struct ThinkingSource;

fn levels(store: &Store) -> Option<Vec<ThinkingLevel>> {
    store
        .session
        .model
        .as_ref()
        .and_then(|model| model.thinking_levels.clone())
        .filter(|levels| !levels.is_empty())
        .or_else(|| store.overlay.data.thinking_levels.clone())
}

/// The level's description (`thinking-selector.ts:8-16`).
pub fn description(level: &ThinkingLevel) -> &'static str {
    match level {
        ThinkingLevel::Off => "No reasoning",
        ThinkingLevel::Minimal => "Very brief reasoning (~1k tokens)",
        ThinkingLevel::Low => "Light reasoning (~2k tokens)",
        ThinkingLevel::Medium => "Moderate reasoning (~8k tokens)",
        ThinkingLevel::High => "Deep reasoning (~16k tokens)",
        ThinkingLevel::Xhigh => "Extra-high reasoning (~32k tokens)",
        ThinkingLevel::Max => "Maximum reasoning",
        ThinkingLevel::Other(_) => "",
    }
}

impl PickSource for ThinkingSource {
    fn title(&self, _store: &Store) -> String {
        "Thinking level".to_string()
    }

    fn header(&self, ctx: &Ctx<'_>) -> Vec<Line<'static>> {
        let key = ctx.store.keymap.shortcut_text(cmd::THINKING_CYCLE);
        let default_note = ctx
            .store
            .session
            .startup_model
            .as_ref()
            .and_then(|s| s.thinking_level.as_ref())
            .map(|level| {
                format!(
                    "{}default: {}",
                    crate::theme::glyphs::set().sep,
                    level.as_str()
                )
            })
            .unwrap_or_default();
        vec![Line::from(Span::styled(
            format!("{key} cycles levels in this chat{default_note}"),
            ctx.theme.style(Token::Muted),
        ))]
    }

    fn placeholder(&self) -> Option<&'static str> {
        None
    }

    fn entries(&self, ctx: &Ctx<'_>, _query: &str) -> Option<Vec<Entry>> {
        let current = ctx
            .store
            .session
            .model
            .as_ref()
            .and_then(|model| model.thinking_level.clone());
        let saved_default = ctx
            .store
            .session
            .startup_model
            .as_ref()
            .and_then(|startup| startup.thinking_level.as_ref());
        let levels = levels(ctx.store)?;
        Some(
            levels
                .iter()
                .enumerate()
                .map(|(index, level)| {
                    let mark = if Some(level) == current.as_ref() {
                        format!(
                            "{} ",
                            crate::theme::glyphs::set().state(&crate::protocol::UiState::Done)
                        )
                    } else {
                        "  ".to_string()
                    };
                    // `columnRow(level, description, 10)`: the label in a 10-column field, the muted description
                    // one gap after it; the selected label is accent and bold.
                    let label = plain(level.as_str());
                    let pad = 10usize.saturating_sub(crate::text::str_width(&label)) + 1;
                    let mut spans = vec![
                        Span::styled(mark, ctx.theme.style(Token::Accent)),
                        Span::styled(label, ctx.theme.style(Token::Text)),
                        Span::raw(" ".repeat(pad)),
                        Span::styled(description(level), ctx.theme.style(Token::Muted)),
                    ];
                    if saved_default == Some(level) {
                        spans.push(Span::styled(
                            format!("{}default", crate::theme::glyphs::set().sep),
                            ctx.theme.style(Token::Accent),
                        ));
                    }
                    Entry::new(index, Line::from(spans)).label(1)
                })
                .collect(),
        )
    }

    fn empty(&self, _store: &Store, _query: &str) -> (String, Option<String>) {
        ("No thinking levels for this model".to_string(), None)
    }

    fn stamp(&self, store: &Store) -> Option<u64> {
        let levels = levels(store)?;
        let levels_stamp = stamp_of(levels.iter().map(ThinkingLevel::as_str));
        let current = store
            .session
            .model
            .as_ref()
            .and_then(|model| model.thinking_level.as_ref())
            .map(ThinkingLevel::as_str);
        let saved_default = store
            .session
            .startup_model
            .as_ref()
            .and_then(|startup| startup.thinking_level.as_ref())
            .map(ThinkingLevel::as_str);
        let model = store
            .session
            .model
            .as_ref()
            .map(|model| (model.provider.as_str(), model.id.as_str()));
        Some(stamp_of([(levels_stamp, current, saved_default, model)]))
    }

    fn confirm(&mut self, id: usize, store: &Store) -> Vec<Action> {
        let Some(level) = levels(store).and_then(|levels| levels.get(id).cloned()) else {
            return Vec::new();
        };
        let outgoing = if store.session.can(&Capability::SetThinking) {
            Outgoing::App(CommandBody::SetThinking {
                level,
                persist: false,
                scope: None,
            })
        } else {
            Outgoing::Rpc(RpcCommand::SetThinkingLevel { level })
        };
        vec![Action::Send(outgoing)]
    }

    fn key(
        &mut self,
        key: &KeyEvent,
        store: &Store,
        current: Option<usize>,
        _query: &str,
    ) -> Option<Vec<Action>> {
        if !store.session.can(&Capability::SetThinking) {
            return None;
        }
        let save = Save::of(store, key)?;
        if key.kind == KeyEventKind::Release {
            return Some(Vec::new());
        }
        let level = levels(store)?.get(current?)?.clone();
        // Switches to the level and saves it as the startup default in `scope`.
        Some(vec![
            Action::Send(Outgoing::App(CommandBody::SetThinking {
                level,
                persist: true,
                scope: save.scope(),
            })),
            Action::Overlay(OverlayAction::CloseTop),
        ])
    }

    fn initial(&self, store: &Store, entries: &[Entry]) -> usize {
        let current = store
            .session
            .model
            .as_ref()
            .and_then(|model| model.thinking_level.clone());
        let Some(levels) = levels(store) else {
            return 0;
        };
        entries
            .iter()
            .position(|entry| levels.get(entry.id) == current.as_ref())
            .unwrap_or(0)
    }

    fn hints(&self, store: &Store, has_rows: bool, _query: &str) -> Vec<Hint> {
        let cancel = hint(key_text(store, cmd::SELECT_CANCEL), "cancel", 0);
        if !has_rows {
            return vec![cancel];
        }
        let mut hints = vec![
            move_hint(store, 1),
            hint(key_text(store, cmd::SELECT_CONFIRM), "select", 1),
            cancel,
        ];
        if store.session.can(&Capability::SetThinking) {
            hints.splice(
                2..2,
                [
                    hint(
                        format!("{}/g", key_text(store, cmd::THINKING_SAVE)),
                        "set default",
                        2,
                    ),
                    hint("p", "project default", 3),
                    hint("m", "model default", 3),
                ],
            );
        }
        hints
    }
}

/// The default a save key stores the level in.
#[derive(Debug, Clone, Copy)]
enum Save {
    /// The `app.thinking.save` key (`ctrl+s`), or plain `g` for terminals that swallow it.
    Global,
    /// `p`.
    Project,
    /// `m`: the current model's.
    Model,
}

impl Save {
    /// The save `key` asks for, `None` for any other key.
    fn of(store: &Store, key: &KeyEvent) -> Option<Self> {
        if store.keymap.is(cmd::THINKING_SAVE, key) {
            return Some(Self::Global);
        }
        if !key.modifiers.is_empty() {
            return None;
        }
        match key.code {
            KeyCode::Char('g') => Some(Self::Global),
            KeyCode::Char('p') => Some(Self::Project),
            KeyCode::Char('m') => Some(Self::Model),
            _ => None,
        }
    }

    /// The command's `scope`: absent for the global default.
    fn scope(self) -> Option<String> {
        match self {
            Self::Global => None,
            Self::Project => Some("project".to_string()),
            Self::Model => Some("model".to_string()),
        }
    }
}

#[cfg(test)]
mod tests {
    use ratatui::crossterm::event::KeyCode;

    use super::super::picker::PickerLayer;
    use super::super::picker::testing::{draw, key, screen};
    use super::*;
    use crate::store::OverlayAction;
    use crate::ui::component::Layer;

    fn store_with(levels: Vec<ThinkingLevel>) -> Store {
        let mut store = Store::new();
        store.overlay.data.thinking_levels = Some(levels);
        store
    }

    fn layer(store: &Store) -> PickerLayer<ThinkingSource> {
        let mut layer = PickerLayer::new(7, ThinkingSource);
        layer.sync(store);
        layer
    }

    #[test]
    fn lists_levels_with_descriptions_without_a_search_line() {
        let store = store_with(vec![ThinkingLevel::Off, ThinkingLevel::High]);
        let (rows, _) = draw(&layer(&store), &store, 70, 14);
        let text = screen(&rows);
        assert!(text.contains("Thinking level"), "{text}");
        assert!(text.contains("No reasoning"), "{text}");
        assert!(text.contains("Deep reasoning (~16k tokens)"), "{text}");
        assert!(!text.contains('⌕'), "{text}");
        // The description sits one gap after a 10-column label; the hints come from the keymap.
        assert!(text.contains("›   off        No reasoning"), "{text}");
        assert!(
            text.contains("↑/↓ move · enter select · esc/ctrl+c cancel"),
            "{text}"
        );
    }

    #[test]
    fn levels_are_not_tinted_and_the_selected_one_is_accent() {
        let store = store_with(vec![ThinkingLevel::Off, ThinkingLevel::High]);
        let theme = crate::theme::Theme::default();
        let ctx = crate::ui::component::Ctx::new(&store, &theme, std::time::Instant::now(), 0.0);
        let area = ratatui::layout::Rect::new(0, 0, 70, 14);
        let mut buf = ratatui::buffer::Buffer::empty(area);
        let mut view = crate::ui::ViewState::new();
        crate::ui::component::Component::render(&layer(&store), &ctx, area, &mut buf, &mut view);
        let (rows, _) = draw(&layer(&store), &store, 70, 14);
        let cell_of = |word: &str| {
            let y = rows.iter().position(|row| row.contains(word)).expect(word);
            let byte = rows[y].find(word).expect(word);
            let x = crate::text::str_width(&rows[y][..byte]);
            buf[(u16::try_from(x).unwrap_or(0), u16::try_from(y).unwrap_or(0))].clone()
        };
        let text = theme.style(Token::Text).fg.unwrap_or_default();
        let accent = theme.style(Token::Accent).fg.unwrap_or_default();
        assert_eq!(cell_of("off").fg, accent, "the selected level");
        assert_eq!(cell_of("high").fg, text, "no tone colour");
    }

    #[test]
    fn j_moves_and_enter_sends_the_chosen_level_then_closes() {
        let store = store_with(vec![ThinkingLevel::Off, ThinkingLevel::High]);
        let mut layer = layer(&store);
        layer.handle_key(&key(KeyCode::Char('j')), &store);
        let outcome = layer.handle_key(&key(KeyCode::Enter), &store);
        let crate::ui::component::KeyOutcome::Consumed(actions) = outcome else {
            panic!("enter was not consumed");
        };
        assert_eq!(
            actions[0],
            Action::Send(Outgoing::Rpc(RpcCommand::SetThinkingLevel {
                level: ThinkingLevel::High
            }))
        );
        assert_eq!(actions[1], Action::Overlay(OverlayAction::Close(7)));
    }

    #[test]
    fn ctrl_s_saves_the_level_as_the_default_when_the_host_can() {
        use ratatui::crossterm::event::{KeyEvent, KeyModifiers};
        let mut store = store_with(vec![ThinkingLevel::Off, ThinkingLevel::High]);
        let save = KeyEvent::new(KeyCode::Char('s'), KeyModifiers::CONTROL);
        let mut plain = layer(&store);
        let before = plain.handle_key(&save, &store);
        assert!(
            !matches!(before, crate::ui::component::KeyOutcome::Consumed(ref a) if !a.is_empty())
        );
        store.session.capabilities = vec![Capability::SetThinking];
        let mut layer = layer(&store);
        layer.handle_key(&key(KeyCode::Char('j')), &store);
        let crate::ui::component::KeyOutcome::Consumed(actions) = layer.handle_key(&save, &store)
        else {
            panic!("ctrl+s was not consumed");
        };
        assert_eq!(
            actions,
            vec![
                Action::Send(Outgoing::App(CommandBody::SetThinking {
                    level: ThinkingLevel::High,
                    persist: true,
                    scope: None,
                })),
                Action::Overlay(OverlayAction::CloseTop),
            ]
        );
        let (rows, _) = draw(&layer, &store, 90, 14);
        let text = screen(&rows);
        assert!(text.contains("set default"), "{text}");
    }

    #[test]
    fn p_and_m_save_the_level_as_the_project_or_model_default() {
        let mut store = store_with(vec![ThinkingLevel::Off, ThinkingLevel::High]);
        store.session.capabilities = vec![Capability::SetThinking];
        for (letter, scope) in [('p', "project"), ('m', "model")] {
            let mut layer = layer(&store);
            layer.handle_key(&key(KeyCode::Char('j')), &store);
            let crate::ui::component::KeyOutcome::Consumed(actions) =
                layer.handle_key(&key(KeyCode::Char(letter)), &store)
            else {
                panic!("{letter} was not consumed");
            };
            assert_eq!(
                actions,
                vec![
                    Action::Send(Outgoing::App(CommandBody::SetThinking {
                        level: ThinkingLevel::High,
                        persist: true,
                        scope: Some(scope.to_string()),
                    })),
                    Action::Overlay(OverlayAction::CloseTop),
                ]
            );
        }
        let (rows, _) = draw(&layer(&store), &store, 120, 14);
        let text = screen(&rows);
        assert!(
            text.contains("project default") && text.contains("model default"),
            "{text}"
        );
    }

    #[test]
    fn plain_g_saves_the_level_as_the_global_default() {
        let mut store = store_with(vec![ThinkingLevel::Off, ThinkingLevel::High]);
        store.session.capabilities = vec![Capability::SetThinking];
        let mut layer = layer(&store);
        layer.handle_key(&key(KeyCode::Char('j')), &store);
        let crate::ui::component::KeyOutcome::Consumed(actions) =
            layer.handle_key(&key(KeyCode::Char('g')), &store)
        else {
            panic!("g was not consumed");
        };
        assert_eq!(
            actions,
            vec![
                Action::Send(Outgoing::App(CommandBody::SetThinking {
                    level: ThinkingLevel::High,
                    persist: true,
                    scope: None,
                })),
                Action::Overlay(OverlayAction::CloseTop),
            ]
        );
        let (rows, _) = draw(&layer, &store, 120, 14);
        assert!(screen(&rows).contains("/g set default"));
    }

    #[test]
    fn scope_letters_do_nothing_without_the_capability() {
        let store = store_with(vec![ThinkingLevel::Off, ThinkingLevel::High]);
        let mut layer = layer(&store);
        let outcome = layer.handle_key(&key(KeyCode::Char('p')), &store);
        assert!(
            !matches!(outcome, crate::ui::component::KeyOutcome::Consumed(ref a) if !a.is_empty())
        );
    }

    #[test]
    fn an_empty_list_names_the_model() {
        let store = store_with(Vec::new());
        let (rows, _) = draw(&layer(&store), &store, 70, 12);
        assert!(screen(&rows).contains("No thinking levels for this model"));
    }

    #[test]
    fn saved_default_thinking_level_is_marked_on_the_row_and_header() {
        use crate::protocol::{StartupModel, StartupModelSource};
        let mut store = store_with(vec![
            ThinkingLevel::Off,
            ThinkingLevel::Medium,
            ThinkingLevel::High,
        ]);
        store.session.startup_model = Some(StartupModel {
            source: StartupModelSource::Global,
            provider: None,
            id: None,
            thinking_level: Some(ThinkingLevel::High),
        });
        let (rows, _) = draw(&layer(&store), &store, 90, 14);
        let text = screen(&rows);
        assert!(text.contains("default: high"), "{text}");
        assert!(
            rows.iter()
                .any(|row| row.contains("high") && row.contains("· default")),
            "{text}"
        );
    }

    #[test]
    fn narrow_widths_keep_the_frame_inside() {
        let store = store_with(vec![ThinkingLevel::Medium]);
        let (rows, _) = draw(&layer(&store), &store, 28, 10);
        assert!(rows.iter().all(|row| crate::text::str_width(row) <= 28));
    }
}
