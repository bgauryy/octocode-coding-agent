//! The command selector (`/help` with no name; opened by `open{view: "commands", query}`): the host's slash
//! commands from `host.commands` (a name another command lists as an alias is no row, its row says `also /alias`,
//! skills come last), a name column and the muted description (`[tag] description · also /alias · argument hint`),
//! typed search seeded with `query` that keeps the highlighted command while it still matches. Enter puts `/name ` in
//! the editor.
//!
//! A query that names a command exactly shows that command's usage in the
//! chat; the host decides that before it opens this view.

use ratatui::text::{Line, Span};

use crate::keymap::cmd;
use crate::store::{Action, EditorAction, Store, SubmitKind};
use crate::text::{fuzzy, str_width};
use crate::theme::Token;
use crate::ui::command_menu::{is_skill, menu_commands};
use crate::ui::component::{Ctx, Hint};

use super::picker::{Entry, PickSource, hint, key_text, move_hint, stamp_of};

pub struct CommandsSource;

impl PickSource for CommandsSource {
    fn title(&self, _store: &Store) -> String {
        "Commands".to_string()
    }

    fn entries(&self, ctx: &Ctx<'_>, query: &str) -> Option<Vec<Entry>> {
        let catalog = menu_commands(ctx.store);
        let sep = crate::theme::glyphs::set().sep;
        let fallback: Vec<super::super::command_menu::MenuCommand> = if catalog.is_empty() {
            crate::ui::popup::FALLBACK_COMMANDS
                .iter()
                .enumerate()
                .map(|(idx, &(name, desc, aliases))| {
                    let alias_list: Vec<String> =
                        aliases.iter().map(|alias| (*alias).to_string()).collect();
                    let detail = if alias_list.is_empty() {
                        desc.to_string()
                    } else {
                        let also = alias_list
                            .iter()
                            .map(|alias| format!("/{alias}"))
                            .collect::<Vec<_>>()
                            .join(" ");
                        format!("{desc}{sep}also {also}")
                    };
                    super::super::command_menu::MenuCommand {
                        index: idx,
                        name: name.to_string(),
                        label: name.to_string(),
                        aliases: alias_list,
                        detail,
                        skill: false,
                    }
                })
                .collect()
        } else {
            Vec::new()
        };
        let rows: &[super::super::command_menu::MenuCommand] = if catalog.is_empty() {
            &fallback
        } else {
            catalog.as_slice()
        };
        let order: Vec<usize> = if query.is_empty() {
            (0..rows.len()).collect()
        } else {
            let texts: Vec<String> = rows
                .iter()
                .map(|row| {
                    format!(
                        "/{} {} {}",
                        row.label.trim(),
                        row.aliases.join(" "),
                        row.detail
                    )
                })
                .collect();
            fuzzy::rank(&texts, query.trim_start_matches('/'), usize::MAX, false)
                .into_iter()
                .map(|hit| hit.index)
                .collect()
        };
        let column = order
            .iter()
            .map(|position| 1 + str_width(rows[*position].label.trim()))
            .max()
            .unwrap_or(0)
            .clamp(12, 36);
        Some(
            order
                .into_iter()
                .map(|position| {
                    let row = &rows[position];
                    let label = format!("/{}", row.label.trim());
                    let description = &row.detail;
                    let pad = column.saturating_sub(str_width(&label)) + 1;
                    let mut spans = vec![Span::styled(label, ctx.theme.style(Token::Text))];
                    if !description.is_empty() {
                        spans.push(Span::raw(" ".repeat(pad)));
                        spans.push(Span::styled(
                            description.clone(),
                            ctx.theme.style(Token::Muted),
                        ));
                    }
                    Entry::new(row.index, Line::from(spans)).label(0)
                })
                .collect(),
        )
    }

    fn stamp(&self, store: &Store) -> Option<u64> {
        Some(stamp_of(store.session.commands.iter().map(|entry| {
            (
                entry.name.as_str(),
                entry.description.as_str(),
                &entry.aliases,
                is_skill(entry),
                entry.argument_hint.as_deref(),
                entry.source_tag.as_deref(),
            )
        })))
    }

    fn empty(&self, _store: &Store, query: &str) -> (String, Option<String>) {
        if query.trim().is_empty() {
            ("No commands".to_string(), None)
        } else {
            (format!("No commands match \"{}\"", query.trim()), None)
        }
    }

    fn confirm(&mut self, id: usize, store: &Store) -> Vec<Action> {
        // A command that takes no argument and opens a local picker runs at once.
        let fallback_zero_arg = store.session.commands.is_empty()
            && crate::ui::popup::FALLBACK_COMMANDS
                .get(id)
                .is_some_and(|&(name, _, _)| {
                    matches!(name, "tree" | "keys")
                        && crate::store::overlay::is_zero_arg_local_picker(name)
                });
        if fallback_zero_arg
            || store.session.commands.get(id).is_some_and(|entry| {
                entry.argument_hint.is_none()
                    && crate::store::overlay::is_zero_arg_local_picker(&entry.name)
            })
        {
            let name = if store.session.commands.is_empty() {
                crate::ui::popup::FALLBACK_COMMANDS[id].0
            } else {
                store.session.commands[id].name.as_str()
            };
            return vec![
                Action::Editor(EditorAction::SetText(format!("/{name}"))),
                Action::Submit(SubmitKind::Default),
            ];
        }
        let name = if store.session.commands.is_empty() {
            crate::ui::popup::FALLBACK_COMMANDS
                .get(id)
                .map(|&(name, _, _)| name)
        } else {
            store
                .session
                .commands
                .get(id)
                .map(|entry| entry.name.as_str())
        };
        name.map(|name| Action::Editor(EditorAction::SetText(format!("/{name} "))))
            .into_iter()
            .collect()
    }

    fn query_changed(&mut self) -> bool {
        true
    }

    fn hints(&self, store: &Store, has_rows: bool, _query: &str) -> Vec<Hint> {
        // `SearchableSelectorComponent.syncHints`: a narrow line drops the arrows first.
        let close = hint(key_text(store, cmd::SELECT_CANCEL), "close", 0);
        if !has_rows {
            return vec![close];
        }
        vec![
            move_hint(store, 2),
            hint(key_text(store, cmd::SELECT_CONFIRM), "insert command", 1),
            close,
        ]
    }
}

#[cfg(test)]
mod tests {
    use ratatui::crossterm::event::KeyCode;

    use super::super::picker::PickerLayer;
    use super::super::picker::testing::{draw, key, screen};
    use super::*;
    use crate::protocol::{CommandEntry, CommandSource};
    use crate::store::OverlayAction;
    use crate::ui::component::{KeyOutcome, Layer};

    fn command(name: &str, description: &str, aliases: &[&str]) -> CommandEntry {
        CommandEntry {
            name: name.into(),
            aliases: aliases.iter().map(|alias| (*alias).to_string()).collect(),
            description: description.into(),
            ..CommandEntry::default()
        }
    }

    fn store() -> Store {
        let mut store = Store::new();
        let mut custom = command("deploy", "Ship it", &[]);
        custom.source_tag = Some("p".into());
        custom.argument_hint = Some("<target>".into());
        store.session.commands = vec![
            command("resume", "Resume a session", &["r"]),
            command("r", "", &[]),
            custom,
            command("model", "Pick a model\u{1b}[31m", &[]),
        ];
        store
    }

    fn layer(store: &Store, query: &str) -> PickerLayer<CommandsSource> {
        let mut layer = PickerLayer::new(9, CommandsSource);
        layer.query = query.to_string();
        layer.sync(store);
        layer
    }

    #[test]
    fn aliases_are_no_rows_and_tags_show() {
        let store = store();
        let (rows, _) = draw(&layer(&store, ""), &store, 90, 14);
        let text = screen(&rows);
        assert!(text.contains("also /r"), "{text}");
        assert!(text.contains("[p] Ship it · <target>"), "{text}");
        assert!(
            text.contains("enter insert command · esc/ctrl+c close"),
            "{text}"
        );
        assert!(
            !text
                .lines()
                .any(|line| line.trim_start_matches(['│', ' ', '›']).starts_with("/r ")),
            "{text}"
        );
        assert!(!text.contains('\u{1b}'), "{text}");
    }

    #[test]
    fn the_query_seeds_the_search_and_enter_writes_the_command_into_the_editor() {
        let store = store();
        let mut layer = layer(&store, "deploy");
        let (rows, _) = draw(&layer, &store, 90, 14);
        let text = screen(&rows);
        assert!(
            text.contains("/deploy") && !text.contains("/model"),
            "{text}"
        );
        let KeyOutcome::Consumed(actions) = layer.handle_key(&key(KeyCode::Enter), &store) else {
            panic!("not consumed");
        };
        assert_eq!(
            actions[0],
            Action::Editor(EditorAction::SetText("/deploy ".to_string()))
        );
    }

    #[test]
    fn enter_on_a_zero_argument_local_picker_opens_it_at_once() {
        let mut store = store();
        store
            .session
            .commands
            .push(command("tree", "Session tree", &[]));
        let mut layer = layer(&store, "tree");
        let KeyOutcome::Consumed(actions) = layer.handle_key(&key(KeyCode::Enter), &store) else {
            panic!("not consumed");
        };
        assert_eq!(
            actions,
            vec![
                Action::Editor(EditorAction::SetText("/tree".to_string())),
                Action::Submit(SubmitKind::Default),
                Action::Overlay(OverlayAction::Close(9)),
            ]
        );
    }

    #[test]
    fn changing_only_the_source_refreshes_skill_order_and_preserves_host_indices() {
        let mut store = store();
        let stamp = CommandsSource.stamp(&store);
        store.session.commands[0].source = CommandSource::Skill;
        assert_ne!(stamp, CommandsSource.stamp(&store));
        let rows = menu_commands(&store);
        assert_eq!(
            rows.iter().map(|row| row.index).collect::<Vec<_>>(),
            vec![2, 3, 0]
        );
        assert_eq!(rows[2].detail, "Resume a session");
    }

    #[test]
    fn tags_and_aliases_are_single_line_and_inert() {
        let mut store = Store::new();
        let mut entry = command("show", "", &["s\nshort\u{202e}", "s2"]);
        entry.source_tag = Some("\x1b[31mproject\tlocal".into());
        store.session.commands.push(entry);
        assert_eq!(
            menu_commands(&store)[0].detail,
            "[project local] · also /s short /s2"
        );
    }

    #[test]
    fn narrow_terminals_stay_inside_the_frame() {
        let store = store();
        let (rows, _) = draw(&layer(&store, ""), &store, 26, 12);
        assert!(rows.iter().all(|row| str_width(row) <= 26));
    }
}
