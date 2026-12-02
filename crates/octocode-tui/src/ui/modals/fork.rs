//! The fork picker (`/fork`, `/clone` with a chosen message): the user messages of RPC `get_fork_messages`,
//! oldest first, each as one line of plain text with a muted `Message i of N` line; the last message is selected
//! first; typing filters and keeps the highlighted message while it still matches; Enter sends RPC
//! `fork{entryId}`.
//!
//! Source: `modes/interactive/components/user-message-selector.ts`,
//! `interactive-mode/session-navigation.ts:75-110`. The host puts the chosen text in the editor draft.

use ratatui::text::{Line, Span};

use crate::keymap::cmd;
use crate::protocol::RpcCommand;
use crate::store::{Action, Outgoing, Store};
use crate::text::fuzzy;
use crate::theme::Token;
use crate::ui::component::{Ctx, Hint};

use super::picker::{Entry, PickSource, hint, key_text, plain, stamp_of};

pub struct ForkSource;

impl PickSource for ForkSource {
    fn title(&self, _store: &Store) -> String {
        "Fork from a message".to_string()
    }

    fn header(&self, ctx: &Ctx<'_>) -> Vec<Line<'static>> {
        vec![Line::from(Span::styled(
            "Copies the conversation up to the chosen message into a new session",
            ctx.theme.style(Token::Muted),
        ))]
    }

    fn placeholder(&self) -> Option<&'static str> {
        Some("type to search messages")
    }

    fn entries(&self, ctx: &Ctx<'_>, query: &str) -> Option<Vec<Entry>> {
        let messages = ctx.store.overlay.data.fork_messages.as_ref()?;
        let total = messages.len();
        // The whole message as one row (`plainText`); the row is cut to the width.
        let texts: Vec<String> = messages.iter().map(|m| plain(&m.text)).collect();
        let order: Vec<usize> = if query.is_empty() {
            (0..total).collect()
        } else {
            fuzzy::rank(&texts, query, usize::MAX, false)
                .into_iter()
                .map(|hit| hit.index)
                .collect()
        };
        Some(
            order
                .into_iter()
                .map(|index| Entry {
                    heading: None,
                    id: index,
                    lines: vec![
                        Line::from(Span::styled(
                            texts[index].clone(),
                            ctx.theme.style(Token::Text),
                        )),
                        Line::from(Span::styled(
                            format!("Message {} of {total}", index + 1),
                            ctx.theme.style(Token::Muted),
                        )),
                    ],
                    accent: vec![(0, true)],
                    anchor: 0,
                })
                .collect(),
        )
    }

    fn stamp(&self, store: &Store) -> Option<u64> {
        let messages = store.overlay.data.fork_messages.as_ref()?;
        Some(stamp_of(messages.iter().map(|message| {
            (message.entry_id.as_str(), message.text.as_str())
        })))
    }

    fn empty(&self, _store: &Store, query: &str) -> (String, Option<String>) {
        if query.trim().is_empty() {
            ("No user messages".to_string(), None)
        } else {
            (format!("No user messages match \"{}\"", query.trim()), None)
        }
    }

    fn confirm(&mut self, id: usize, store: &Store) -> Vec<Action> {
        store
            .overlay
            .data
            .fork_messages
            .as_ref()
            .and_then(|messages| messages.get(id))
            .map(|message| {
                Action::Send(Outgoing::Rpc(RpcCommand::Fork {
                    entry_id: message.entry_id.clone(),
                }))
            })
            .into_iter()
            .collect()
    }

    fn initial(&self, _store: &Store, entries: &[Entry]) -> usize {
        entries.len().saturating_sub(1)
    }

    fn query_changed(&mut self) -> bool {
        true
    }

    fn hints(&self, store: &Store, _has_rows: bool, _query: &str) -> Vec<Hint> {
        vec![
            hint(key_text(store, cmd::SELECT_CONFIRM), "fork", 1),
            hint(key_text(store, cmd::SELECT_CANCEL), "cancel", 0),
        ]
    }
}

#[cfg(test)]
mod tests {
    use ratatui::crossterm::event::KeyCode;

    use super::super::picker::PickerLayer;
    use super::super::picker::testing::{draw, key, screen, typed};
    use super::*;
    use crate::protocol::ForkMessage;
    use crate::ui::component::{KeyOutcome, Layer};

    fn store() -> Store {
        let mut store = Store::new();
        store.overlay.data.fork_messages = Some(vec![
            ForkMessage {
                entry_id: "e1".into(),
                text: "first question\nwith detail".into(),
            },
            ForkMessage {
                entry_id: "e2".into(),
                text: "日本語のメッセージ about parsing".into(),
            },
            ForkMessage {
                entry_id: "e3".into(),
                text: "latest".into(),
            },
        ]);
        store
    }

    #[test]
    fn starts_on_the_last_message_and_forks_it() {
        let store = store();
        let mut layer = PickerLayer::new(3, ForkSource);
        layer.sync(&store);
        let KeyOutcome::Consumed(actions) = layer.handle_key(&key(KeyCode::Enter), &store) else {
            panic!("not consumed");
        };
        assert_eq!(
            actions[0],
            Action::Send(Outgoing::Rpc(RpcCommand::Fork {
                entry_id: "e3".into()
            }))
        );
    }

    #[test]
    fn rows_say_which_message_they_are_and_survive_wide_text() {
        let store = store();
        let mut layer = PickerLayer::new(3, ForkSource);
        layer.sync(&store);
        for width in [24u16, 60, 120] {
            let (rows, _) = draw(&layer, &store, width, 16);
            assert!(
                rows.iter()
                    .all(|row| crate::text::str_width(row) <= usize::from(width))
            );
        }
        let (rows, _) = draw(&layer, &store, 80, 16);
        let text = screen(&rows);
        assert!(text.contains("  Message 3 of 3"), "{text}");
        assert!(!text.contains("    Message"), "one indent: {text}");
        assert!(text.contains("日本語"), "{text}");
        assert!(text.contains("first question with detail"), "{text}");
        assert!(text.contains("enter fork · esc/ctrl+c cancel"), "{text}");
    }

    #[test]
    fn narrowing_the_search_keeps_the_highlighted_message() {
        let store = store();
        let mut layer = PickerLayer::new(3, ForkSource);
        layer.sync(&store);
        layer.handle_key(&key(KeyCode::Up), &store);
        typed(&mut layer, &store, "a");
        let KeyOutcome::Consumed(actions) = layer.handle_key(&key(KeyCode::Enter), &store) else {
            panic!("not consumed");
        };
        assert_eq!(
            actions[0],
            Action::Send(Outgoing::Rpc(RpcCommand::Fork {
                entry_id: "e2".into()
            }))
        );
        typed(&mut layer, &store, "zz");
        let (rows, _) = draw(&layer, &store, 80, 16);
        assert!(screen(&rows).contains("No user messages match \"azz\" · esc clears"));
    }

    #[test]
    fn typing_filters_and_esc_clears_before_closing() {
        let store = store();
        let mut layer = PickerLayer::new(3, ForkSource);
        layer.sync(&store);
        typed(&mut layer, &store, "latest");
        let (rows, _) = draw(&layer, &store, 80, 16);
        assert!(!screen(&rows).contains("first question"));
        let KeyOutcome::Consumed(first) = layer.handle_key(&key(KeyCode::Esc), &store) else {
            panic!("not consumed");
        };
        assert!(first.is_empty(), "the first Esc only clears the query");
        let KeyOutcome::Consumed(second) = layer.handle_key(&key(KeyCode::Esc), &store) else {
            panic!("not consumed");
        };
        assert!(!second.is_empty(), "the second Esc closes");
    }

    #[test]
    fn no_messages_reads_no_user_messages() {
        let mut store = Store::new();
        store.overlay.data.fork_messages = Some(Vec::new());
        let mut layer = PickerLayer::new(3, ForkSource);
        layer.sync(&store);
        let (rows, _) = draw(&layer, &store, 80, 12);
        assert!(screen(&rows).contains("No user messages"));
    }
}
