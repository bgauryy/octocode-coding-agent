//! Accepting a row and the popup's key handling.

use super::*;

// ---------------------------------------------------------------------------------------------------------------
// Accepting
// ---------------------------------------------------------------------------------------------------------------

impl PopupState {
    /// The edit that completes the prefix with `item` (`applyCompletion`); `None` when the text before the cursor no
    /// longer ends in the prefix.
    pub(super) fn completion_edit(
        &self,
        item: &PopupItem,
        text: &str,
        cursor: usize,
    ) -> Option<Edit> {
        let start = cursor.checked_sub(self.prefix.len())?;
        if text.get(start..cursor)? != self.prefix {
            return None;
        }
        let after = text.get(cursor..)?;
        let quoted_prefix = self.prefix.starts_with('"') || self.prefix.starts_with("@\"");
        let trailing_quote = item.value.ends_with(['"', '\'']);
        // A `!` line's row is a plain path: it replaces the `@` and its quotes.
        let plain_path = self.prefix.starts_with('@') && !item.value.starts_with('@');
        // The quote the value closes replaces the one already after the cursor.
        let end = if quoted_prefix && (trailing_quote || plain_path) && after.starts_with('"') {
            cursor + 1
        } else {
            cursor
        };
        let (insert, back) = match self.kind {
            Some(PopupKind::Command | PopupKind::Skill) => (format!("/{} ", item.value), 0),
            // A directory's closing quote stays after the cursor so the user keeps completing inside it.
            _ if item.kind == ItemKind::Directory => {
                (item.value.clone(), usize::from(trailing_quote))
            }
            // `@` files get a trailing space; arguments and plain paths insert the value alone.
            _ if self.prefix.starts_with('@') => (format!("{} ", item.value), 0),
            _ => (item.value.clone(), 0),
        };
        // Avoid leaving a double space when completing `@file` or `/command` right before existing space.
        let end = if end == cursor && insert.ends_with(' ') && after.starts_with(' ') {
            cursor + 1
        } else {
            end
        };
        let cursor_after = (back > 0).then(|| start + insert.len() - back);
        Some(Edit {
            start,
            end,
            text: insert,
            cursor: cursor_after,
        })
    }
}

impl Edit {
    /// The editor actions: the replacement, then the cursor when it does not end the inserted text.
    pub(super) fn actions(self) -> Vec<Action> {
        let mut actions = vec![Action::Editor(EditorAction::ReplaceRange {
            start: self.start,
            end: self.end,
            text: self.text,
        })];
        if let Some(cursor) = self.cursor {
            actions.push(Action::Editor(EditorAction::SetCursor(cursor)));
        }
        actions
    }
}

/// Clicks item `index`: standalone slash commands (or `/model`, which opens the model picker modal)
/// execute immediately like `Enter`; commands that require an inline argument, `@` paths, and shell
/// items insert and continue completion.
pub fn click_index(view: &mut ViewState, index: usize, store: &Store) -> Vec<Action> {
    view.popup.sync(store);
    if view.popup.kind == Some(PopupKind::Command)
        && let Some(item) = view.popup.items.get(index)
    {
        let name = item.value.as_str();
        let takes_args = name != "model"
            && (name == "help"
                || find_command(&store.session.commands, name).is_some_and(|entry| {
                    entry.argument_kind.as_deref() == Some("path")
                        || !entry.argument_values.is_empty()
                        || requires_argument(entry)
                }));
        if !takes_args {
            view.popup.selected = index;
            if let KeyOutcome::Consumed(actions) = confirm(view, store) {
                return actions;
            }
        }
    }
    accept_index(view, index, store)
}

/// Accepts item `index` (Tab, or Right on a directory): inserts it, then a directory in an `@` list reopens
/// on its children and a command continues with its arguments (`acceptCompletion`, `continueCommandCompletion`).
pub fn accept_index(view: &mut ViewState, index: usize, store: &Store) -> Vec<Action> {
    view.popup.sync(store);
    let popup = &mut view.popup;
    let Some(item) = popup.items.get(index).cloned() else {
        return Vec::new();
    };
    let (text, cursor) = text_and_cursor(store);
    let Some(edit) = popup.completion_edit(&item, text, cursor) else {
        popup.close();
        return Vec::new();
    };
    let drill = popup.prefix.starts_with('@') && item.kind == ItemKind::Directory;
    // The text before the cursor once inserted: a slash command (first line) that ends in whitespace lists arguments.
    let line_start = text[..edit.start].rfind('\n').map_or(0, |at| at + 1);
    let head = &text[line_start..edit.start];
    let continues = line_start == 0
        && format!("{head}{}", edit.text).trim_start().starts_with('/')
        && edit.text.ends_with(char::is_whitespace);
    popup.close();
    popup.dismissed = None;
    popup.armed = drill || continues;
    popup.keyed = true;
    edit.actions()
}

fn plain_chars(key: &KeyEvent) -> Option<char> {
    match key.code {
        KeyCode::Char(ch)
            if !key
                .modifiers
                .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT | KeyModifiers::SUPER) =>
        {
            Some(ch)
        }
        _ => None,
    }
}

/// A `!` draft with the cursor on its first line: the host's shell completion applies.
fn is_shell_line(store: &Store) -> bool {
    let (text, cursor) = text_and_cursor(store);
    is_shell_draft(store) && !text[..cursor].contains('\n')
}

/// `path` as the shell reads it: quoted when it must be, with a leading `~/` left outside so it still expands.
pub(super) fn shell_path(path: &str) -> String {
    match path.strip_prefix("~/") {
        Some(rest) if !rest.is_empty() => format!("~/{}", quote_if_needed(rest)),
        _ => quote_if_needed(path),
    }
}

/// Tab with no list: a command list inside a slash command, else a forced file list (one match inserts at once).
fn tab_completion(view: &mut ViewState, store: &Store) -> KeyOutcome {
    let status = store.session.files_status.view(store.now);
    let popup = &mut view.popup;
    popup.dismissed = None;
    popup.adopt_index(store);
    let (text, cursor) = text_and_cursor(store);
    let line_start = text[..cursor].rfind('\n').map_or(0, |at| at + 1);
    let before = &text[line_start..cursor];
    let first_line = line_start == 0;
    let slash_context = first_line && before.trim_start().starts_with('/');
    let (context, forced) = if slash_context {
        (
            detect(
                before,
                first_line,
                Mode::Open,
                &store.session.commands,
                !store.session.models.is_empty(),
                is_shell_draft(store),
            ),
            false,
        )
    } else {
        let trimmed = before.trim();
        if trimmed.starts_with('/') && !trimmed.contains(' ') {
            return KeyOutcome::consumed();
        }
        (
            detect(
                before,
                first_line,
                Mode::Force,
                &store.session.commands,
                !store.session.models.is_empty(),
                is_shell_draft(store),
            ),
            true,
        )
    };
    let Some(context) = context else {
        return KeyOutcome::consumed();
    };
    let Some(built) = popup.build(&context, store, status) else {
        return KeyOutcome::consumed();
    };
    if forced && built.items.len() == 1 {
        // An explicit Tab with one match inserts it at once (`insertCompletion` only: no list follows).
        popup.prefix = built.prefix;
        popup.kind = Some(built.kind);
        let item = built.items[0].clone();
        let edit = popup.completion_edit(&item, text, cursor);
        popup.close();
        popup.keyed = true;
        return edit.map_or_else(KeyOutcome::consumed, |edit| {
            KeyOutcome::Consumed(edit.actions())
        });
    }
    popup.apply(context, store, status, cursor, forced);
    KeyOutcome::consumed()
}

/// CJK letters (`cjkBreakRegex`: Han, Hiragana, Katakana, Hangul, Bopomofo, with their punctuation).
fn is_cjk(ch: char) -> bool {
    matches!(
        u32::from(ch),
        0x1100..=0x11FF
            | 0x2E80..=0x2FFF
            | 0x3000..=0x31FF
            | 0x3200..=0x9FFF
            | 0xA960..=0xA97F
            | 0xAC00..=0xD7FF
            | 0xF900..=0xFAFF
            | 0xFE30..=0xFE4F
            | 0xFF00..=0xFFEF
            | 0x20000..=0x3FFFF
    )
}

/// The key may open a closed list with the change it makes (`typingTriggersAutocomplete`, and
/// `refreshAutocompleteAfterDelete` for character deletes); `detect` then decides whether the text asks for one.
pub(super) fn arms(key: &KeyEvent, store: &Store) -> bool {
    if let Some(ch) = plain_chars(key) {
        return matches!(ch, '/' | '@' | '#' | '.' | '-' | '_' | ':' | '~' | '"')
            || ch.is_ascii_alphanumeric()
            || is_cjk(ch);
    }
    store
        .keymap
        .command(KeyContext::Editor, key)
        .is_some_and(|command| command == cmd::DELETE_BACK || command == cmd::DELETE_FORWARD)
}

/// `tui.select.cancel` closes the list unless another app action owns the key: Esc (`app.interrupt`) and Ctrl+C
/// (`app.clear`) yield to an open list, so the first press closes only the list and keeps the draft.
pub(super) fn cancels(key: &KeyEvent, store: &Store) -> bool {
    store.keymap.command(KeyContext::List, key) == Some(cmd::SELECT_CANCEL)
        && store
            .keymap
            .command(KeyContext::Global, key)
            .is_none_or(|global| matches!(global, cmd::INTERRUPT | cmd::CLEAR))
}

/// Exactly `ctrl+<ch>` (`matchesKey(data, "ctrl+p")`): `shift+ctrl+p` stays the model cycle.
fn is_ctrl(key: &KeyEvent, ch: char) -> bool {
    key.code == KeyCode::Char(ch) && key.modifiers == KeyModifiers::CONTROL
}

/// Popup keys: Tab with no list, and the list's keys while it is open.
pub fn handle_key(view: &mut ViewState, key: &KeyEvent, store: &Store) -> KeyOutcome {
    view.popup.sync(store);
    if key.kind == KeyEventKind::Release || matches!(key.code, KeyCode::Modifier(_)) {
        return KeyOutcome::Pass;
    }
    // The change this key makes is typed (not a paste), and may open a closed list.
    view.popup.keyed = true;
    view.popup.armed = arms(key, store);
    if plain_chars(key).is_some_and(|ch| matches!(ch, '@' | '#' | '/')) {
        // A new trigger character reopens a list the user closed with Esc.
        view.popup.dismissed = None;
    }
    if !view.popup.is_open() {
        if store.keymap.command(KeyContext::Editor, key) == Some(cmd::TAB) {
            view.popup.armed = false;
            if store.extension.editor_complete && is_shell_line(store) {
                return KeyOutcome::action(Action::Extension(ExtensionAction::Complete));
            }
            return tab_completion(view, store);
        }
        return KeyOutcome::Pass;
    }

    if cancels(key, store) {
        let popup = &mut view.popup;
        if popup.prefix.starts_with('@') {
            popup.dismissed = Some(Dismissed {
                start: popup.trigger,
            });
        }
        popup.close();
        popup.armed = false;
        popup.slash_waiting = false;
        return KeyOutcome::consumed();
    }
    if is_ctrl(key, 'p') || is_ctrl(key, 'n') {
        view.popup
            .move_selection(if is_ctrl(key, 'p') { -1 } else { 1 });
        return KeyOutcome::consumed();
    }
    if let Some(command) = store.keymap.command(KeyContext::List, key) {
        match command {
            cmd::SELECT_UP => {
                view.popup.move_selection(-1);
                return KeyOutcome::consumed();
            }
            cmd::SELECT_DOWN => {
                view.popup.move_selection(1);
                return KeyOutcome::consumed();
            }
            cmd::SELECT_CONFIRM => return confirm(view, store),
            _ => {}
        }
    }
    let command = store.keymap.command(KeyContext::Editor, key);
    if command == Some(cmd::CURSOR_RIGHT) {
        let drill = (view.popup.prefix.starts_with('@')
            || view.popup.kind == Some(PopupKind::Path))
            && view
                .popup
                .items
                .get(view.popup.selected)
                .is_some_and(|item| item.kind == ItemKind::Directory);
        if drill {
            let selected = view.popup.selected;
            return KeyOutcome::Consumed(accept_index(view, selected, store));
        }
    }
    if command == Some(cmd::TAB) {
        if view.popup.items.get(view.popup.selected).is_some() {
            let selected = view.popup.selected;
            return KeyOutcome::Consumed(accept_index(view, selected, store));
        }
        return KeyOutcome::consumed();
    }
    KeyOutcome::Pass
}

/// Enter: inserts the selected row; a command name (or an argument typed in full) then runs. Nothing follows an
/// insert that does not run (`cancelAutocomplete`).
pub(super) fn confirm(view: &mut ViewState, store: &Store) -> KeyOutcome {
    let popup = &mut view.popup;
    popup.armed = false;
    if popup.enter_runs_line(store) {
        popup.close();
        return KeyOutcome::Pass;
    }
    let Some(item) = popup.items.get(popup.selected).cloned() else {
        // An `@` list still indexing has nothing to insert; Enter must not send the half-typed prompt.
        return if popup.indexing {
            KeyOutcome::consumed()
        } else {
            KeyOutcome::Pass
        };
    };
    if item.kind == ItemKind::Directory {
        // A directory opens (its entries list next); it is never the finished answer.
        let selected = popup.selected;
        return KeyOutcome::Consumed(accept_index(view, selected, store));
    }
    // A command that requires an argument (`<path>`, `<interval> <prompt>`) inserts `/cmd ` and continues
    // into its argument completion instead of submitting bare into a missing-argument refusal.
    if popup.kind == Some(PopupKind::Command)
        && find_command(&store.session.commands, &item.value).is_some_and(requires_argument)
    {
        let selected = popup.selected;
        return KeyOutcome::Consumed(accept_index(view, selected, store));
    }
    let (text, cursor) = text_and_cursor(store);
    // When `/model ` was Tab-completed and the user immediately presses Enter without typing or
    // navigating an inline argument, submit bare `/model` so the ModelPicker modal opens instead
    // of silently inserting row 0 into the editor.
    if popup.kind == Some(PopupKind::Argument)
        && popup.prefix.is_empty()
        && popup.selected == 0
        && !popup.navigated
        && text.trim() == "/model"
    {
        popup.close();
        popup.dismissed = None;
        return KeyOutcome::Consumed(vec![Action::Submit(SubmitKind::Default)]);
    }
    let Some(edit) = popup.completion_edit(&item, text, cursor) else {
        popup.close();
        return KeyOutcome::Pass;
    };
    let line_start = text[..cursor].rfind('\n').map_or(0, |at| at + 1);
    let before = &text[line_start..cursor];
    let at_input_start = line_start == 0 && text[..edit.start].trim().is_empty();
    let mid_input_skill = !at_input_start && ends_in_slash_token(before).is_some();
    let command_argument = line_start == 0 && before.trim_start().starts_with('/');
    let mut inserted = String::with_capacity(text.len() + edit.text.len());
    inserted.push_str(&text[..edit.start]);
    inserted.push_str(&edit.text);
    inserted.push_str(&text[edit.end.min(text.len())..]);
    let exact = command_argument && inserted.trim_end() == text.trim_end();
    let runs =
        (at_input_start && popup.kind == Some(PopupKind::Command) && !mid_input_skill) || exact;
    popup.close();
    popup.dismissed = None;
    let mut actions = edit.actions();
    if runs {
        actions.push(Action::Submit(SubmitKind::Default));
    }
    KeyOutcome::Consumed(actions)
}
