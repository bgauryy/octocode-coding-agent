//! The command selector (`/help` with no name; opened by `open{view: "commands", query}`): the host's slash
//! commands from `host.commands` (a name another command lists as an alias is no row, its row says `also /alias`,
//! skills come last), a name column and the muted description (`[tag] description · also /alias · argument hint`),
//! typed search seeded with `query` that keeps the highlighted command while it still matches. Enter puts `/name ` in
//! the editor.
//!
//! Source: `modes/interactive/interactive-mode/command-dispatch.ts:149-168`, `command-menu.ts:51-70`,
//! `components/searchable-selector.ts:21-44`. A query that names a command exactly shows that command's usage in the
//! chat; the host decides that before it opens this view.

use ratatui::text::{Line, Span};

use crate::keymap::cmd;
use crate::protocol::{CommandEntry, CommandSource};
use crate::store::{Action, EditorAction, Store};
use crate::text::{fuzzy, str_width};
use crate::theme::Token;
use crate::ui::component::{Ctx, Hint};

use super::picker::{Entry, PickSource, hint, key_text, move_hint, plain, stamp_of};

pub struct CommandsSource;

fn is_skill(entry: &CommandEntry) -> bool {
    entry.source == CommandSource::Skill || entry.name.starts_with("skill:")
}

/// `(entry index, label, description)` for each row, in menu order.
fn menu(store: &Store) -> Vec<(usize, String, String)> {
    let catalog = &store.session.commands;
    let alias_names: Vec<&str> = catalog
        .iter()
        .flat_map(|entry| entry.aliases.iter().map(String::as_str))
        .collect();
    let mut rows: Vec<(usize, String, String, bool)> = catalog
        .iter()
        .enumerate()
        .filter(|(_, entry)| is_skill(entry) || !alias_names.contains(&entry.name.as_str()))
        .map(|(index, entry)| {
            let mut description = plain(&entry.description);
            if let Some(tag) = entry.source_tag.as_deref().filter(|tag| !tag.is_empty()) {
                description = if description.is_empty() {
                    format!("[{tag}]")
                } else {
                    format!("[{tag}] {description}")
                };
            }
            if !entry.aliases.is_empty() && !is_skill(entry) {
                let also = format!(
                    "also {}",
                    entry
                        .aliases
                        .iter()
                        .map(|alias| format!("/{alias}"))
                        .collect::<Vec<_>>()
                        .join(" ")
                );
                description = if description.is_empty() {
                    also
                } else {
                    format!("{description} · {also}")
                };
            }
            // `CommandSelectorComponent`: the argument hint after the description.
            if let Some(argument) = entry
                .argument_hint
                .as_deref()
                .map(plain)
                .filter(|hint| !hint.is_empty())
            {
                description = if description.is_empty() {
                    argument
                } else {
                    format!("{description} · {argument}")
                };
            }
            (
                index,
                format!("/{}", plain(&entry.name)),
                description,
                is_skill(entry),
            )
        })
        .collect();
    rows.sort_by_key(|row| row.3);
    rows.into_iter()
        .map(|(index, label, description, _)| (index, label, description))
        .collect()
}

impl PickSource for CommandsSource {
    fn title(&self, _store: &Store) -> String {
        "Commands".to_string()
    }

    fn entries(&self, ctx: &Ctx<'_>, query: &str) -> Option<Vec<Entry>> {
        let rows = menu(ctx.store);
        let order: Vec<usize> = if query.is_empty() {
            (0..rows.len()).collect()
        } else {
            let texts: Vec<String> = rows
                .iter()
                .map(|(index, label, description)| {
                    let aliases = ctx
                        .store
                        .session
                        .commands
                        .get(*index)
                        .map(|entry| entry.aliases.join(" "))
                        .unwrap_or_default();
                    format!("{label} {aliases} {description}")
                })
                .collect();
            fuzzy::rank(&texts, query.trim_start_matches('/'), usize::MAX, false)
                .into_iter()
                .map(|hit| hit.index)
                .collect()
        };
        let column = order
            .iter()
            .map(|position| str_width(&rows[*position].1))
            .max()
            .unwrap_or(0)
            .clamp(12, 36);
        Some(
            order
                .into_iter()
                .map(|position| {
                    let (index, label, description) = &rows[position];
                    let pad = column.saturating_sub(str_width(label)) + 1;
                    let mut spans = vec![Span::styled(label.clone(), ctx.theme.style(Token::Text))];
                    if !description.is_empty() {
                        spans.push(Span::raw(" ".repeat(pad)));
                        spans.push(Span::styled(
                            description.clone(),
                            ctx.theme.style(Token::Muted),
                        ));
                    }
                    Entry::new(*index, Line::from(spans)).label(0)
                })
                .collect(),
        )
    }

    fn stamp(&self, store: &Store) -> Option<u64> {
        Some(stamp_of(store.session.commands.iter().map(|entry| {
            (
                entry.name.as_str(),
                entry.description.as_str(),
                entry.aliases.join(" "),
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
        store
            .session
            .commands
            .get(id)
            .map(|entry| Action::Editor(EditorAction::SetText(format!("/{} ", entry.name))))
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
    fn narrow_terminals_stay_inside_the_frame() {
        let store = store();
        let (rows, _) = draw(&layer(&store, ""), &store, 26, 12);
        assert!(rows.iter().all(|row| str_width(row) <= 26));
    }
}
