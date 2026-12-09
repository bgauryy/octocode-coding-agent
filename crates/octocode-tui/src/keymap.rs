//! The keymap as data: `(context, chord) -> command id`, with the TypeScript defaults (`packages/tui/src/
//! keybindings.ts` `TUI_KEYBINDINGS`, `packages/coding-agent/src/core/keybindings.ts` `KEYBINDINGS`, non-Windows
//! defaults) and the host's resolved overrides from `host.meta.keybindings` (same ids, same key-id syntax).
//!
//! The table, the key-id parser (`ctrl+shift+p`, `alt+enter`, `super+k`, `pageUp`,
//! `ctrl+-`, `release+ctrl+t`) and matching (press and repeat; `release` chords only on a key release, which a
//! terminal reports only with kitty `REPORT_EVENT_TYPES`; `super` chords only where the terminal reports SUPER).
//! Also here: Windows/WSL defaults (`KeyPlatform`), conflict reporting for user-changed bindings, and key display
//! text (`option` for alt on macOS, `esc`, lowercase, `unbound`) through `Keymap::shortcut_text`.

use std::collections::BTreeMap;

use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyEventKind, KeyModifiers};

/// Where a binding applies. Each input layer asks the keymap with its own context.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum KeyContext {
    /// Always (after every layer passed).
    Global,
    /// The prompt editor.
    Editor,
    /// Any list (popup, pickers, dialogs).
    List,
    /// The transcript (scroll, search, prompt jumps).
    Transcript,
    /// The ask dialog.
    Dialog,
    /// Picker-specific keys (session, tree, models, backlog).
    Picker,
}

/// Command ids (the Node keybinding ids).
pub mod cmd {
    pub const CURSOR_UP: &str = "tui.editor.cursorUp";
    pub const CURSOR_DOWN: &str = "tui.editor.cursorDown";
    pub const CURSOR_LEFT: &str = "tui.editor.cursorLeft";
    pub const CURSOR_RIGHT: &str = "tui.editor.cursorRight";
    pub const WORD_LEFT: &str = "tui.editor.cursorWordLeft";
    pub const WORD_RIGHT: &str = "tui.editor.cursorWordRight";
    pub const LINE_START: &str = "tui.editor.cursorLineStart";
    pub const LINE_END: &str = "tui.editor.cursorLineEnd";
    pub const DELETE_BACK: &str = "tui.editor.deleteCharBackward";
    pub const DELETE_FORWARD: &str = "tui.editor.deleteCharForward";
    pub const DELETE_WORD_BACK: &str = "tui.editor.deleteWordBackward";
    pub const DELETE_WORD_FORWARD: &str = "tui.editor.deleteWordForward";
    pub const DELETE_TO_LINE_START: &str = "tui.editor.deleteToLineStart";
    pub const DELETE_TO_LINE_END: &str = "tui.editor.deleteToLineEnd";
    pub const YANK: &str = "tui.editor.yank";
    pub const YANK_POP: &str = "tui.editor.yankPop";
    pub const JUMP_FORWARD: &str = "tui.editor.jumpForward";
    pub const JUMP_BACKWARD: &str = "tui.editor.jumpBackward";
    pub const EDITOR_PAGE_UP: &str = "tui.editor.pageUp";
    pub const EDITOR_PAGE_DOWN: &str = "tui.editor.pageDown";
    pub const HISTORY_PREVIOUS: &str = "tui.editor.historyPrevious";
    pub const HISTORY_NEXT: &str = "tui.editor.historyNext";
    pub const UNDO: &str = "tui.editor.undo";
    pub const NEW_LINE: &str = "tui.input.newLine";
    pub const SUBMIT: &str = "tui.input.submit";
    pub const TAB: &str = "tui.input.tab";
    pub const COPY: &str = "tui.input.copy";
    pub const SELECT_UP: &str = "tui.select.up";
    pub const SELECT_DOWN: &str = "tui.select.down";
    pub const SELECT_PAGE_UP: &str = "tui.select.pageUp";
    pub const SELECT_PAGE_DOWN: &str = "tui.select.pageDown";
    pub const SELECT_HOME: &str = "tui.select.home";
    pub const SELECT_END: &str = "tui.select.end";
    pub const SELECT_CONFIRM: &str = "tui.select.confirm";
    pub const SELECT_CANCEL: &str = "tui.select.cancel";
    pub const PAGE_UP: &str = "tui.altScreen.pageUp";
    pub const PAGE_DOWN: &str = "tui.altScreen.pageDown";
    pub const HALF_PAGE_UP: &str = "tui.altScreen.halfPageUp";
    pub const HALF_PAGE_DOWN: &str = "tui.altScreen.halfPageDown";
    pub const PREVIOUS_PROMPT: &str = "tui.altScreen.previousPrompt";
    pub const NEXT_PROMPT: &str = "tui.altScreen.nextPrompt";
    pub const SEARCH: &str = "tui.altScreen.search";
    pub const SEARCH_NEXT: &str = "tui.altScreen.searchNext";
    pub const SEARCH_PREVIOUS: &str = "tui.altScreen.searchPrevious";
    pub const SEARCH_CLOSE: &str = "tui.altScreen.searchClose";
    pub const TOP: &str = "tui.altScreen.top";
    pub const BOTTOM: &str = "tui.altScreen.bottom";
    pub const TOGGLE_MOUSE: &str = "tui.altScreen.toggleMouse";
    pub const PERMISSION_CYCLE: &str = "app.permission.cycle";
    pub const ASK_NEXT: &str = "app.ask.next";
    pub const ASK_PREVIOUS: &str = "app.ask.previous";
    pub const ASK_TOGGLE: &str = "app.ask.toggle";
    pub const INTERRUPT: &str = "app.interrupt";
    pub const CLEAR: &str = "app.clear";
    pub const EXIT: &str = "app.exit";
    pub const SUSPEND: &str = "app.suspend";
    pub const THINKING_CYCLE: &str = "app.thinking.cycle";
    pub const MODEL_CYCLE_FORWARD: &str = "app.model.cycleForward";
    pub const MODEL_CYCLE_BACKWARD: &str = "app.model.cycleBackward";
    pub const MODEL_SELECT: &str = "app.model.select";
    pub const TOOLS_EXPAND: &str = "app.tools.expand";
    pub const THINKING_TOGGLE: &str = "app.thinking.toggle";
    pub const EDITOR_EXTERNAL: &str = "app.editor.external";
    pub const MESSAGE_COPY: &str = "app.message.copy";
    pub const MESSAGE_FOLLOW_UP: &str = "app.message.followUp";
    pub const MESSAGE_DEQUEUE: &str = "app.message.dequeue";
    pub const PASTE_IMAGE: &str = "app.clipboard.pasteImage";
    pub const SESSION_NEW: &str = "app.session.new";
    pub const SESSION_TREE: &str = "app.session.tree";
    pub const SESSION_FORK: &str = "app.session.fork";
    pub const SESSION_RESUME: &str = "app.session.resume";
    pub const LOAD_EARLIER: &str = "app.session.loadEarlier";
    pub const LINE_UP: &str = "tui.altScreen.lineUp";
    pub const LINE_DOWN: &str = "tui.altScreen.lineDown";
    pub const THINKING_SAVE: &str = "app.thinking.save";
    pub const SESSION_TOGGLE_NAMED_FILTER: &str = "app.session.toggleNamedFilter";
    pub const SESSION_TOGGLE_PATH: &str = "app.session.togglePath";
    pub const SESSION_TOGGLE_SORT: &str = "app.session.toggleSort";
    pub const SESSION_RENAME: &str = "app.session.rename";
    pub const SESSION_DELETE: &str = "app.session.delete";
    pub const SESSION_MARK: &str = "app.session.mark";
    pub const SESSION_ACTIONS: &str = "app.session.actions";
    pub const SESSION_DELETE_NONINVASIVE: &str = "app.session.deleteNoninvasive";
    pub const TREE_FOLD_OR_UP: &str = "app.tree.foldOrUp";
    pub const TREE_UNFOLD_OR_DOWN: &str = "app.tree.unfoldOrDown";
    pub const TREE_EDIT_LABEL: &str = "app.tree.editLabel";
    pub const TREE_TOGGLE_LABEL_TIMESTAMP: &str = "app.tree.toggleLabelTimestamp";
    pub const TREE_FILTER_DEFAULT: &str = "app.tree.filter.default";
    pub const TREE_FILTER_NO_TOOLS: &str = "app.tree.filter.noTools";
    pub const TREE_FILTER_USER_ONLY: &str = "app.tree.filter.userOnly";
    pub const TREE_FILTER_LABELED_ONLY: &str = "app.tree.filter.labeledOnly";
    pub const TREE_FILTER_ALL: &str = "app.tree.filter.all";
    pub const TREE_FILTER_CYCLE_FORWARD: &str = "app.tree.filter.cycleForward";
    pub const TREE_FILTER_CYCLE_BACKWARD: &str = "app.tree.filter.cycleBackward";
    pub const MODELS_SAVE: &str = "app.models.save";
    pub const MODELS_DETAILS: &str = "app.models.details";
    pub const MODELS_PREFERRED: &str = "app.models.preferred";
    pub const MODELS_ENABLE_ALL: &str = "app.models.enableAll";
    pub const MODELS_CLEAR_ALL: &str = "app.models.clearAll";
    pub const MODELS_TOGGLE_PROVIDER: &str = "app.models.toggleProvider";
    pub const MODELS_REORDER_UP: &str = "app.models.reorderUp";
    pub const MODELS_REORDER_DOWN: &str = "app.models.reorderDown";
    pub const BACKLOG_PREVIOUS_STATE: &str = "app.backlog.previousState";
    pub const BACKLOG_NEXT_STATE: &str = "app.backlog.nextState";
    pub const BACKLOG_ADD: &str = "app.backlog.add";
    pub const BACKLOG_DO: &str = "app.backlog.do";
    pub const BACKLOG_EXPORT: &str = "app.backlog.export";
    pub const BACKLOG_HTML: &str = "app.backlog.html";
    pub const BACKLOG_CLOSE: &str = "app.backlog.close";
}

/// One key chord.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct Chord {
    pub code: KeyCode,
    /// Only CONTROL, ALT, SHIFT and SUPER are compared.
    pub mods: KeyModifiers,
    /// Fires on key release (kitty `REPORT_EVENT_TYPES` terminals only).
    pub release: bool,
}

const COMPARED: KeyModifiers = KeyModifiers::CONTROL
    .union(KeyModifiers::ALT)
    .union(KeyModifiers::SHIFT)
    .union(KeyModifiers::SUPER);

impl Chord {
    /// Parses a key id: modifiers (`ctrl`, `alt`/`option`/`meta`, `shift`, `super`/`cmd`, `release`) joined by `+`,
    /// then a key (`a`, `-`, `]`, `enter`, `escape`, `pageUp`, `f5`, ...). `ctrl++` is ctrl and `+`.
    pub fn parse(spec: &str) -> Option<Self> {
        let spec = spec.trim();
        let (mods_part, key) = match spec.strip_suffix("++") {
            Some(rest) => (rest, "+"),
            None => match spec.rfind('+') {
                Some(index) if index + 1 < spec.len() => (&spec[..index], &spec[index + 1..]),
                _ => ("", spec),
            },
        };
        let mut mods = KeyModifiers::NONE;
        let mut release = false;
        for part in mods_part.split('+').filter(|part| !part.is_empty()) {
            match part.to_ascii_lowercase().as_str() {
                "ctrl" | "control" => mods |= KeyModifiers::CONTROL,
                "alt" | "option" | "meta" => mods |= KeyModifiers::ALT,
                "shift" => mods |= KeyModifiers::SHIFT,
                "super" | "cmd" | "command" | "win" => mods |= KeyModifiers::SUPER,
                "release" => release = true,
                _ => return None,
            }
        }
        let code = match key.to_ascii_lowercase().as_str() {
            "enter" | "return" => KeyCode::Enter,
            "escape" | "esc" => KeyCode::Esc,
            "tab" => {
                if mods.contains(KeyModifiers::SHIFT) {
                    KeyCode::BackTab
                } else {
                    KeyCode::Tab
                }
            }
            "backspace" => KeyCode::Backspace,
            "delete" | "del" => KeyCode::Delete,
            "insert" => KeyCode::Insert,
            "space" => KeyCode::Char(' '),
            "up" => KeyCode::Up,
            "down" => KeyCode::Down,
            "left" => KeyCode::Left,
            "right" => KeyCode::Right,
            "home" => KeyCode::Home,
            "end" => KeyCode::End,
            "pageup" => KeyCode::PageUp,
            "pagedown" => KeyCode::PageDown,
            other if other.len() > 1 && other.starts_with('f') => {
                KeyCode::F(other[1..].parse().ok()?)
            }
            _ => {
                let mut chars = key.chars();
                let ch = chars.next()?;
                if chars.next().is_some() {
                    return None;
                }
                KeyCode::Char(ch.to_ascii_lowercase())
            }
        };
        Some(Self {
            code,
            mods,
            release,
        })
    }

    /// Whether `key` is this chord.
    pub fn matches(&self, key: &KeyEvent) -> bool {
        let release = key.kind == KeyEventKind::Release;
        if release != self.release {
            return false;
        }
        let mut mods = key.modifiers & COMPARED;
        let code = match key.code {
            KeyCode::Char(ch) if ch.is_ascii_uppercase() => {
                mods |= KeyModifiers::SHIFT;
                KeyCode::Char(ch.to_ascii_lowercase())
            }
            // Ctrl+letter is sometimes delivered as a control character.
            KeyCode::Char(ch) if ch.is_ascii_control() => {
                mods |= KeyModifiers::CONTROL;
                KeyCode::Char(((ch as u8) | 0x60) as char)
            }
            // A shifted symbol (`?`, `_`) arrives with SHIFT on some terminals and without on others.
            KeyCode::Char(ch) if !ch.is_alphanumeric() && ch != ' ' => {
                if !self.mods.contains(KeyModifiers::SHIFT) {
                    mods.remove(KeyModifiers::SHIFT);
                }
                KeyCode::Char(ch)
            }
            KeyCode::BackTab => {
                mods |= KeyModifiers::SHIFT;
                KeyCode::BackTab
            }
            other => other,
        };
        code == self.code && mods == self.mods
    }

    /// The chord as a key id (`ctrl+o`, `shift+tab`).
    pub fn display(&self) -> String {
        let mut parts: Vec<String> = Vec::new();
        if self.release {
            parts.push("release".to_string());
        }
        if self.mods.contains(KeyModifiers::CONTROL) {
            parts.push("ctrl".to_string());
        }
        if self.mods.contains(KeyModifiers::ALT) {
            parts.push("alt".to_string());
        }
        if self.mods.contains(KeyModifiers::SHIFT) {
            parts.push("shift".to_string());
        }
        if self.mods.contains(KeyModifiers::SUPER) {
            parts.push("super".to_string());
        }
        let key = match self.code {
            KeyCode::Enter => "enter".to_string(),
            KeyCode::Esc => "esc".to_string(),
            KeyCode::Tab | KeyCode::BackTab => "tab".to_string(),
            KeyCode::Backspace => "backspace".to_string(),
            KeyCode::Delete => "delete".to_string(),
            KeyCode::Char(' ') => "space".to_string(),
            KeyCode::Up => "up".to_string(),
            KeyCode::Down => "down".to_string(),
            KeyCode::Left => "left".to_string(),
            KeyCode::Right => "right".to_string(),
            KeyCode::Home => "home".to_string(),
            KeyCode::End => "end".to_string(),
            KeyCode::PageUp => "pageUp".to_string(),
            KeyCode::PageDown => "pageDown".to_string(),
            KeyCode::F(n) => format!("f{n}"),
            KeyCode::Char(ch) => ch.to_string(),
            other => format!("{other:?}").to_lowercase(),
        };
        parts.push(key);
        parts.join("+")
    }
}

/// One command's binding.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Binding {
    pub command: String,
    pub context: KeyContext,
    pub chords: Vec<Chord>,
    /// The key ids as written (defaults or the host's), for display: `shift+ctrl+t` stays in that order.
    pub specs: Vec<String>,
}

/// Where the keymap runs; picks the default bindings that differ by platform (`core/keybindings.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum KeyPlatform {
    /// Linux and anything else.
    #[default]
    Unix,
    /// macOS: `alt` is printed `option`; tree fold keys prefer `alt+left`.
    Darwin,
    /// `win32`: `ctrl+z` undoes, nothing suspends.
    Windows,
    /// Linux under WSL: the Windows terminal's shortcuts apply, `alt+z` undoes. The host reports it as `wsl`.
    Wsl,
}

impl KeyPlatform {
    /// From `host.meta.platform` (`darwin`, `win32`, `linux`, or `wsl` for Linux under WSL).
    pub fn from_host(platform: Option<&str>) -> Self {
        match platform {
            Some("darwin") => Self::Darwin,
            Some("win32") => Self::Windows,
            Some("wsl") => Self::Wsl,
            _ => Self::Unix,
        }
    }

    /// `useWindowsKeybindings`: Windows itself or WSL.
    pub const fn windows_style(self) -> bool {
        matches!(self, Self::Windows | Self::Wsl)
    }
}

/// A key claimed by more than one binding the user changed (`KeybindingConflict`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct KeyConflict {
    pub key: String,
    pub commands: Vec<String>,
}

/// Key text as every hint and shortcut table shows it (`formatKeyText`): lowercase, `esc` for `escape`, `option` for
/// `alt` on macOS. `key` may hold several keys joined by `/`.
pub fn format_key_text(key: &str, platform: KeyPlatform) -> String {
    key.split('/')
        .map(|one| {
            one.split('+')
                .map(|part| {
                    let lower = part.to_lowercase();
                    if lower == "escape" {
                        "esc".to_string()
                    } else if platform == KeyPlatform::Darwin && lower == "alt" {
                        "option".to_string()
                    } else {
                        lower
                    }
                })
                .collect::<Vec<_>>()
                .join("+")
        })
        .collect::<Vec<_>>()
        .join("/")
}

/// The resolved keymap.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Keymap {
    bindings: Vec<Binding>,
    platform: KeyPlatform,
    conflicts: Vec<KeyConflict>,
}

/// `(command, context, default key ids)`, in Node table order.
const DEFAULTS: &[(&str, KeyContext, &[&str])] = {
    use KeyContext::{Dialog, Editor, Global, List, Picker, Transcript};
    &[
        (cmd::CURSOR_UP, Editor, &["up"]),
        (cmd::CURSOR_DOWN, Editor, &["down"]),
        (cmd::CURSOR_LEFT, Editor, &["left", "ctrl+b"]),
        (cmd::CURSOR_RIGHT, Editor, &["right", "ctrl+f"]),
        (cmd::WORD_LEFT, Editor, &["alt+left", "ctrl+left", "alt+b"]),
        (
            cmd::WORD_RIGHT,
            Editor,
            &["alt+right", "ctrl+right", "alt+f"],
        ),
        (cmd::LINE_START, Editor, &["home", "ctrl+a"]),
        (cmd::LINE_END, Editor, &["end", "ctrl+e"]),
        (cmd::DELETE_BACK, Editor, &["backspace"]),
        (cmd::DELETE_FORWARD, Editor, &["delete", "ctrl+d"]),
        (cmd::DELETE_WORD_BACK, Editor, &["ctrl+w", "alt+backspace"]),
        (cmd::DELETE_WORD_FORWARD, Editor, &["alt+d", "alt+delete"]),
        (cmd::DELETE_TO_LINE_START, Editor, &["ctrl+u"]),
        (cmd::DELETE_TO_LINE_END, Editor, &["ctrl+k"]),
        (cmd::YANK, Editor, &["ctrl+y"]),
        (cmd::YANK_POP, Editor, &["alt+y"]),
        (cmd::JUMP_FORWARD, Editor, &["ctrl+]"]),
        (cmd::JUMP_BACKWARD, Editor, &["ctrl+alt+]"]),
        (cmd::EDITOR_PAGE_UP, Editor, &["pageUp", "ctrl+pageUp"]),
        (
            cmd::EDITOR_PAGE_DOWN,
            Editor,
            &["pageDown", "ctrl+pageDown"],
        ),
        (cmd::HISTORY_PREVIOUS, Editor, &[]),
        (cmd::HISTORY_NEXT, Editor, &[]),
        (cmd::UNDO, Editor, &["ctrl+-"]),
        (cmd::NEW_LINE, Editor, &["shift+enter", "ctrl+j"]),
        (cmd::SUBMIT, Editor, &["enter"]),
        (cmd::TAB, Editor, &["tab"]),
        (cmd::COPY, Transcript, &["ctrl+c"]),
        (cmd::SELECT_UP, List, &["up"]),
        (cmd::SELECT_DOWN, List, &["down"]),
        (cmd::SELECT_PAGE_UP, List, &["pageUp"]),
        (cmd::SELECT_PAGE_DOWN, List, &["pageDown"]),
        (cmd::SELECT_HOME, List, &["home"]),
        (cmd::SELECT_END, List, &["end"]),
        (cmd::SELECT_CONFIRM, List, &["enter"]),
        (cmd::SELECT_CANCEL, List, &["escape", "ctrl+c"]),
        (cmd::PAGE_UP, Transcript, &["pageUp"]),
        (cmd::PAGE_DOWN, Transcript, &["pageDown"]),
        (cmd::HALF_PAGE_UP, Transcript, &["shift+pageUp"]),
        (cmd::HALF_PAGE_DOWN, Transcript, &["shift+pageDown"]),
        (
            cmd::PREVIOUS_PROMPT,
            Transcript,
            &["ctrl+shift+up", "ctrl+up"],
        ),
        (
            cmd::NEXT_PROMPT,
            Transcript,
            &["ctrl+shift+down", "ctrl+down"],
        ),
        (cmd::SEARCH, Transcript, &["ctrl+shift+f"]),
        (cmd::SEARCH_NEXT, Transcript, &["enter", "ctrl+g"]),
        (
            cmd::SEARCH_PREVIOUS,
            Transcript,
            &["shift+enter", "ctrl+shift+g"],
        ),
        (cmd::SEARCH_CLOSE, Transcript, &["escape"]),
        (cmd::TOP, Transcript, &["ctrl+home"]),
        (cmd::BOTTOM, Transcript, &["ctrl+end"]),
        (cmd::TOGGLE_MOUSE, Global, &["alt+m"]),
        (cmd::PERMISSION_CYCLE, Global, &["shift+tab"]),
        (cmd::ASK_NEXT, Dialog, &["tab", "right"]),
        (cmd::ASK_PREVIOUS, Dialog, &["shift+tab", "left"]),
        (cmd::ASK_TOGGLE, Dialog, &["space"]),
        (cmd::INTERRUPT, Global, &["escape"]),
        (cmd::CLEAR, Global, &["ctrl+c"]),
        (cmd::EXIT, Global, &["ctrl+d"]),
        (cmd::SUSPEND, Global, &["ctrl+z"]),
        (cmd::THINKING_CYCLE, Global, &["shift+ctrl+t"]),
        (cmd::MODEL_CYCLE_FORWARD, Global, &["ctrl+p"]),
        (cmd::MODEL_CYCLE_BACKWARD, Global, &["shift+ctrl+p"]),
        (cmd::MODEL_SELECT, Global, &["ctrl+l"]),
        (cmd::TOOLS_EXPAND, Global, &["ctrl+o"]),
        (cmd::THINKING_TOGGLE, Global, &["ctrl+t"]),
        (cmd::EDITOR_EXTERNAL, Global, &["ctrl+g"]),
        (cmd::MESSAGE_COPY, Global, &["ctrl+x"]),
        (cmd::MESSAGE_FOLLOW_UP, Editor, &["alt+enter"]),
        (cmd::MESSAGE_DEQUEUE, Editor, &["alt+up"]),
        (cmd::PASTE_IMAGE, Editor, &["ctrl+v"]),
        (cmd::SESSION_NEW, Global, &[]),
        (cmd::SESSION_TREE, Global, &[]),
        (cmd::SESSION_FORK, Global, &[]),
        (cmd::SESSION_RESUME, Global, &[]),
        (cmd::LOAD_EARLIER, Transcript, &["alt+pageUp"]),
        (cmd::LINE_UP, Transcript, &[]),
        (cmd::LINE_DOWN, Transcript, &[]),
        (cmd::THINKING_SAVE, Global, &["ctrl+s"]),
        (cmd::SESSION_TOGGLE_NAMED_FILTER, Picker, &["ctrl+n"]),
        (cmd::TREE_FOLD_OR_UP, Picker, &["ctrl+left", "alt+left"]),
        (
            cmd::TREE_UNFOLD_OR_DOWN,
            Picker,
            &["ctrl+right", "alt+right"],
        ),
        (cmd::TREE_EDIT_LABEL, Picker, &["shift+l"]),
        (cmd::TREE_TOGGLE_LABEL_TIMESTAMP, Picker, &["shift+t"]),
        (cmd::SESSION_TOGGLE_PATH, Picker, &["ctrl+p"]),
        (cmd::SESSION_TOGGLE_SORT, Picker, &["ctrl+s"]),
        (cmd::SESSION_RENAME, Picker, &["ctrl+r"]),
        (cmd::SESSION_DELETE, Picker, &["ctrl+d"]),
        (cmd::SESSION_MARK, Picker, &["ctrl+x"]),
        (cmd::SESSION_ACTIONS, Picker, &["ctrl+o"]),
        (cmd::SESSION_DELETE_NONINVASIVE, Picker, &["ctrl+backspace"]),
        (cmd::MODELS_SAVE, Picker, &["ctrl+s"]),
        (cmd::MODELS_DETAILS, Picker, &["alt+i"]),
        (cmd::MODELS_PREFERRED, Picker, &["alt+s"]),
        (cmd::MODELS_ENABLE_ALL, Picker, &["ctrl+a"]),
        (cmd::MODELS_CLEAR_ALL, Picker, &["ctrl+x"]),
        (cmd::MODELS_TOGGLE_PROVIDER, Picker, &["ctrl+p"]),
        (cmd::MODELS_REORDER_UP, Picker, &["alt+up"]),
        (cmd::MODELS_REORDER_DOWN, Picker, &["alt+down"]),
        (cmd::TREE_FILTER_DEFAULT, Picker, &["ctrl+d"]),
        (cmd::TREE_FILTER_NO_TOOLS, Picker, &["ctrl+t"]),
        (cmd::TREE_FILTER_USER_ONLY, Picker, &["ctrl+u"]),
        (cmd::TREE_FILTER_LABELED_ONLY, Picker, &["ctrl+l"]),
        (cmd::TREE_FILTER_ALL, Picker, &["ctrl+a"]),
        (cmd::TREE_FILTER_CYCLE_FORWARD, Picker, &["ctrl+o"]),
        (cmd::TREE_FILTER_CYCLE_BACKWARD, Picker, &["shift+ctrl+o"]),
        (cmd::BACKLOG_PREVIOUS_STATE, Picker, &["left"]),
        (cmd::BACKLOG_NEXT_STATE, Picker, &["right"]),
        (cmd::BACKLOG_ADD, Picker, &["a"]),
        (cmd::BACKLOG_DO, Picker, &["d"]),
        (cmd::BACKLOG_EXPORT, Picker, &["e"]),
        (cmd::BACKLOG_HTML, Picker, &["h"]),
        (cmd::BACKLOG_CLOSE, Picker, &["q"]),
    ]
};

/// The defaults that differ from the table above on `platform` (`core/keybindings.ts`).
fn platform_keys(platform: KeyPlatform, command: &str) -> Option<&'static [&'static str]> {
    let windows = platform.windows_style();
    match command {
        cmd::UNDO => match platform {
            KeyPlatform::Windows => Some(&["ctrl+z"]),
            KeyPlatform::Wsl => Some(&["alt+z"]),
            _ => None,
        },
        cmd::PREVIOUS_PROMPT if windows => Some(&["ctrl+up"]),
        cmd::NEXT_PROMPT if windows => Some(&["ctrl+down"]),
        cmd::SEARCH if windows => Some(&["ctrl+f"]),
        cmd::THINKING_CYCLE if windows => Some(&["alt+t"]),
        cmd::MODEL_CYCLE_BACKWARD if windows => Some(&["alt+p"]),
        cmd::MESSAGE_FOLLOW_UP if windows => Some(&["ctrl+q"]),
        cmd::MESSAGE_DEQUEUE if windows => Some(&["alt+q"]),
        cmd::PASTE_IMAGE if windows => Some(&["alt+v"]),
        cmd::SUSPEND if platform == KeyPlatform::Windows => Some(&[]),
        cmd::TREE_FOLD_OR_UP if platform == KeyPlatform::Darwin => Some(&["alt+left", "ctrl+left"]),
        cmd::TREE_UNFOLD_OR_DOWN if platform == KeyPlatform::Darwin => {
            Some(&["alt+right", "ctrl+right"])
        }
        _ => None,
    }
}

/// Drops repeated key ids, keeping the first (`normalizeKeys`).
fn dedupe(keys: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::with_capacity(keys.len());
    for key in keys {
        if !out.contains(key) {
            out.push(key.clone());
        }
    }
    out
}

impl Default for Keymap {
    fn default() -> Self {
        Self::defaults()
    }
}

impl Keymap {
    /// The default bindings (non-Windows).
    pub fn defaults() -> Self {
        Self::build(KeyPlatform::Unix, &BTreeMap::new())
    }

    /// The default bindings on `platform`.
    #[cfg(test)]
    pub fn for_platform(platform: KeyPlatform) -> Self {
        Self::build(platform, &BTreeMap::new())
    }

    /// The defaults with the host's resolved bindings applied (an id the host sends replaces that id's keys).
    #[cfg(test)]
    pub fn with_overrides(overrides: &BTreeMap<String, Vec<String>>) -> Self {
        Self::build(KeyPlatform::Unix, overrides)
    }

    /// The host's resolved bindings on its platform (`host.meta.platform`, `host.meta.keybindings`).
    pub fn for_host(platform: Option<&str>, overrides: &BTreeMap<String, Vec<String>>) -> Self {
        Self::build(KeyPlatform::from_host(platform), overrides)
    }

    fn build(platform: KeyPlatform, overrides: &BTreeMap<String, Vec<String>>) -> Self {
        let mut changed: Vec<(&str, Vec<String>)> = Vec::new();
        let bindings = DEFAULTS
            .iter()
            .map(|(command, context, base)| {
                let defaults: Vec<String> = platform_keys(platform, command)
                    .unwrap_or(base)
                    .iter()
                    .map(|key| (*key).to_string())
                    .collect();
                let specs = match overrides.get(*command) {
                    Some(keys) => {
                        let keys = dedupe(keys);
                        if keys != defaults {
                            changed.push((command, keys.clone()));
                        }
                        keys
                    }
                    None => defaults,
                };
                Binding {
                    command: (*command).to_string(),
                    context: *context,
                    chords: specs.iter().filter_map(|key| Chord::parse(key)).collect(),
                    specs,
                }
            })
            .collect();
        // A key two user-changed commands both claim (the defaults may share keys across contexts, so only changes
        // count, as in the Node manager).
        let mut claims: Vec<(Chord, String, Vec<String>)> = Vec::new();
        for (command, keys) in &changed {
            for key in keys {
                let Some(chord) = Chord::parse(key) else {
                    continue;
                };
                match claims.iter_mut().find(|(known, _, _)| *known == chord) {
                    Some((_, _, commands)) => {
                        if !commands.iter().any(|known| known == command) {
                            commands.push((*command).to_string());
                        }
                    }
                    None => claims.push((chord, key.clone(), vec![(*command).to_string()])),
                }
            }
        }
        let conflicts = claims
            .into_iter()
            .filter(|(_, _, commands)| commands.len() > 1)
            .map(|(_, key, commands)| KeyConflict { key, commands })
            .collect();
        Self {
            bindings,
            platform,
            conflicts,
        }
    }

    pub fn platform(&self) -> KeyPlatform {
        self.platform
    }

    /// Keys claimed by more than one command the user changed.
    #[cfg(test)]
    pub fn conflicts(&self) -> &[KeyConflict] {
        &self.conflicts
    }

    /// The command `key` triggers in `context`.
    pub fn command(&self, context: KeyContext, key: &KeyEvent) -> Option<&str> {
        self.bindings
            .iter()
            .find(|binding| {
                binding.context == context && binding.chords.iter().any(|chord| chord.matches(key))
            })
            .map(|binding| binding.command.as_str())
    }

    /// Whether `key` triggers `command` (in whatever context it is bound).
    pub fn is(&self, command: &str, key: &KeyEvent) -> bool {
        self.bindings.iter().any(|binding| {
            binding.command == command && binding.chords.iter().any(|chord| chord.matches(key))
        })
    }

    /// Whether a key release is bound (only then does a release act; presses and repeats act otherwise).
    pub fn wants_release(&self, key: &KeyEvent) -> bool {
        self.bindings
            .iter()
            .flat_map(|binding| &binding.chords)
            .any(|chord| chord.release && chord.matches(key))
    }

    /// The key ids bound to `command`, for matching (`["ctrl+o"]`); empty when unbound. For text a person reads, use
    /// `shortcut_text`.
    pub fn keys(&self, command: &str) -> Vec<String> {
        self.bindings
            .iter()
            .filter(|binding| binding.command == command)
            .flat_map(|binding| binding.chords.iter().map(Chord::display))
            .collect()
    }

    /// The binding as hints and shortcut tables print it (`shortcutText`): keys joined by `/`, lowercase, `esc`,
    /// `option` for `alt` on macOS, and `unbound` when none.
    pub fn shortcut_text(&self, command: &str) -> String {
        let specs: Vec<&str> = self
            .bindings
            .iter()
            .filter(|binding| binding.command == command)
            .flat_map(|binding| binding.specs.iter().map(String::as_str))
            .collect();
        if specs.is_empty() {
            "unbound".to_string()
        } else {
            format_key_text(&specs.join("/"), self.platform)
        }
    }

    pub fn bindings(&self) -> &[Binding] {
        &self.bindings
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(code: KeyCode, mods: KeyModifiers) -> KeyEvent {
        KeyEvent::new(code, mods)
    }

    #[test]
    fn parses_key_ids() {
        assert_eq!(
            Chord::parse("ctrl+c").map(|c| (c.code, c.mods)),
            Some((KeyCode::Char('c'), KeyModifiers::CONTROL))
        );
        assert_eq!(
            Chord::parse("shift+tab").map(|c| c.code),
            Some(KeyCode::BackTab)
        );
        assert_eq!(
            Chord::parse("ctrl+-").map(|c| c.code),
            Some(KeyCode::Char('-'))
        );
        assert_eq!(
            Chord::parse("ctrl++").map(|c| c.code),
            Some(KeyCode::Char('+'))
        );
        assert_eq!(
            Chord::parse("pageUp").map(|c| c.code),
            Some(KeyCode::PageUp)
        );
        assert_eq!(
            Chord::parse("super+k").map(|c| c.mods),
            Some(KeyModifiers::SUPER)
        );
        assert_eq!(
            Chord::parse("release+ctrl+t").map(|c| c.release),
            Some(true)
        );
        assert_eq!(Chord::parse("hyper+x"), None);
        assert_eq!(Chord::parse("f5").map(|c| c.code), Some(KeyCode::F(5)));
    }

    #[test]
    fn matches_terminal_variants() {
        let shift_l = Chord::parse("shift+l");
        assert!(shift_l.is_some_and(|c| c.matches(&key(KeyCode::Char('L'), KeyModifiers::SHIFT))));
        assert!(shift_l.is_some_and(|c| c.matches(&key(KeyCode::Char('L'), KeyModifiers::NONE))));
        let question = Chord::parse("?");
        assert!(question.is_some_and(|c| c.matches(&key(KeyCode::Char('?'), KeyModifiers::SHIFT))));
        let backtab = Chord::parse("shift+tab");
        assert!(backtab.is_some_and(|c| c.matches(&key(KeyCode::BackTab, KeyModifiers::NONE))));
        let release = KeyEvent::new_with_kind(
            KeyCode::Char('c'),
            KeyModifiers::CONTROL,
            KeyEventKind::Release,
        );
        assert!(Chord::parse("ctrl+c").is_some_and(|c| !c.matches(&release)));
        assert!(Chord::parse("release+ctrl+c").is_some_and(|c| c.matches(&release)));
    }

    #[test]
    fn resolves_commands_by_context_and_overrides() {
        let keymap = Keymap::defaults();
        let ctrl_o = key(KeyCode::Char('o'), KeyModifiers::CONTROL);
        assert_eq!(
            keymap.command(KeyContext::Global, &ctrl_o),
            Some(cmd::TOOLS_EXPAND)
        );
        assert_eq!(keymap.command(KeyContext::Editor, &ctrl_o), None);
        let overrides =
            BTreeMap::from([(cmd::TOOLS_EXPAND.to_string(), vec!["ctrl+e".to_string()])]);
        let keymap = Keymap::with_overrides(&overrides);
        assert_eq!(keymap.command(KeyContext::Global, &ctrl_o), None);
        assert_eq!(keymap.keys(cmd::TOOLS_EXPAND), vec!["ctrl+e".to_string()]);
    }

    fn overrides(pairs: &[(&str, &[&str])]) -> BTreeMap<String, Vec<String>> {
        pairs
            .iter()
            .map(|(id, keys)| {
                (
                    (*id).to_string(),
                    keys.iter().map(|key| (*key).to_string()).collect(),
                )
            })
            .collect()
    }

    #[test]
    fn windows_and_wsl_defaults_differ_from_unix() {
        let unix = Keymap::for_platform(KeyPlatform::Unix);
        let win = Keymap::for_platform(KeyPlatform::Windows);
        let wsl = Keymap::for_platform(KeyPlatform::Wsl);
        let ctrl_z = key(KeyCode::Char('z'), KeyModifiers::CONTROL);
        let alt_z = key(KeyCode::Char('z'), KeyModifiers::ALT);
        assert!(!unix.is(cmd::UNDO, &ctrl_z));
        assert!(win.is(cmd::UNDO, &ctrl_z));
        assert!(wsl.is(cmd::UNDO, &alt_z));
        // Windows has no suspend; WSL and Unix keep ctrl+z.
        assert_eq!(win.shortcut_text(cmd::SUSPEND), "unbound");
        assert_eq!(wsl.shortcut_text(cmd::SUSPEND), "ctrl+z");
        assert_eq!(wsl.shortcut_text(cmd::SEARCH), "ctrl+f");
        assert_eq!(unix.shortcut_text(cmd::SEARCH), "ctrl+shift+f");
        assert_eq!(win.shortcut_text(cmd::PREVIOUS_PROMPT), "ctrl+up");
        assert_eq!(
            unix.shortcut_text(cmd::PREVIOUS_PROMPT),
            "ctrl+shift+up/ctrl+up"
        );
        assert_eq!(win.shortcut_text(cmd::THINKING_CYCLE), "alt+t");
        assert_eq!(win.shortcut_text(cmd::MESSAGE_FOLLOW_UP), "ctrl+q");
        assert_eq!(win.shortcut_text(cmd::MESSAGE_DEQUEUE), "alt+q");
        assert_eq!(win.shortcut_text(cmd::PASTE_IMAGE), "alt+v");
        assert_eq!(win.shortcut_text(cmd::MODEL_CYCLE_BACKWARD), "alt+p");
        assert_eq!(
            unix.shortcut_text(cmd::MODEL_CYCLE_BACKWARD),
            "shift+ctrl+p"
        );
    }

    #[test]
    fn host_platform_selects_the_profile() {
        assert_eq!(
            Keymap::for_host(Some("win32"), &BTreeMap::new()).platform(),
            KeyPlatform::Windows
        );
        assert_eq!(
            Keymap::for_host(Some("wsl"), &BTreeMap::new()).platform(),
            KeyPlatform::Wsl
        );
        assert_eq!(
            Keymap::for_host(None, &BTreeMap::new()).platform(),
            KeyPlatform::Unix
        );
    }

    #[test]
    fn key_text_uses_option_for_alt_on_macos_only() {
        assert_eq!(
            format_key_text("alt+Enter/escape", KeyPlatform::Darwin),
            "option+enter/esc"
        );
        assert_eq!(
            format_key_text("alt+enter/escape", KeyPlatform::Unix),
            "alt+enter/esc"
        );
        let mac = Keymap::for_platform(KeyPlatform::Darwin);
        assert_eq!(mac.shortcut_text(cmd::TOGGLE_MOUSE), "option+m");
        assert_eq!(mac.shortcut_text(cmd::LOAD_EARLIER), "option+pageup");
        assert_eq!(mac.shortcut_text(cmd::PERMISSION_CYCLE), "shift+tab");
        assert_eq!(mac.shortcut_text(cmd::INTERRUPT), "esc");
        assert_eq!(mac.shortcut_text(cmd::LINE_UP), "unbound");
        assert_eq!(mac.shortcut_text("no.such.command"), "unbound");
    }

    #[test]
    fn a_host_override_shows_as_written_and_an_empty_one_is_unbound() {
        let map = overrides(&[
            (cmd::TOOLS_EXPAND, &["super+k", "ctrl+o"]),
            (cmd::SUSPEND, &[]),
        ]);
        let keymap = Keymap::for_host(Some("darwin"), &map);
        assert_eq!(keymap.shortcut_text(cmd::TOOLS_EXPAND), "super+k/ctrl+o");
        assert_eq!(keymap.shortcut_text(cmd::SUSPEND), "unbound");
        let ctrl_z = key(KeyCode::Char('z'), KeyModifiers::CONTROL);
        assert_eq!(keymap.command(KeyContext::Global, &ctrl_z), None);
        let super_k = key(KeyCode::Char('k'), KeyModifiers::SUPER);
        assert_eq!(
            keymap.command(KeyContext::Global, &super_k),
            Some(cmd::TOOLS_EXPAND)
        );
        // Without SUPER the chord does not fire.
        let plain_k = key(KeyCode::Char('k'), KeyModifiers::NONE);
        assert_eq!(keymap.command(KeyContext::Global, &plain_k), None);
    }

    #[test]
    fn release_chords_fire_only_on_release() {
        let map = overrides(&[(cmd::THINKING_TOGGLE, &["release+ctrl+t"])]);
        let keymap = Keymap::with_overrides(&map);
        let press = key(KeyCode::Char('t'), KeyModifiers::CONTROL);
        let release = KeyEvent::new_with_kind(
            KeyCode::Char('t'),
            KeyModifiers::CONTROL,
            KeyEventKind::Release,
        );
        assert_eq!(keymap.command(KeyContext::Global, &press), None);
        assert_eq!(
            keymap.command(KeyContext::Global, &release),
            Some(cmd::THINKING_TOGGLE)
        );
        assert!(keymap.wants_release(&release));
        assert!(!Keymap::defaults().wants_release(&release));
    }

    #[test]
    fn conflicts_report_keys_two_changed_commands_claim() {
        let clean = Keymap::for_host(Some("linux"), &BTreeMap::new());
        assert!(clean.conflicts().is_empty());
        // Resolved defaults repeated verbatim are not user changes: no conflicts even where keys repeat by context.
        let same = overrides(&[(cmd::SESSION_DELETE, &["ctrl+d"])]);
        assert!(Keymap::with_overrides(&same).conflicts().is_empty());
        let map = overrides(&[
            (cmd::TOOLS_EXPAND, &["ctrl+e", "ctrl+e"]),
            (cmd::THINKING_TOGGLE, &["ctrl+e"]),
            (cmd::MODEL_SELECT, &["ctrl+m"]),
        ]);
        let keymap = Keymap::with_overrides(&map);
        assert_eq!(
            keymap.conflicts(),
            &[KeyConflict {
                key: "ctrl+e".to_string(),
                commands: vec![
                    cmd::TOOLS_EXPAND.to_string(),
                    cmd::THINKING_TOGGLE.to_string()
                ],
            }]
        );
        // Duplicate ids inside one binding collapse.
        assert_eq!(keymap.keys(cmd::TOOLS_EXPAND), vec!["ctrl+e".to_string()]);
    }

    #[test]
    fn picker_and_unbound_scroll_commands_have_node_defaults() {
        let keymap = Keymap::defaults();
        let ctrl_backspace = key(KeyCode::Backspace, KeyModifiers::CONTROL);
        assert_eq!(
            keymap.command(KeyContext::Picker, &ctrl_backspace),
            Some(cmd::SESSION_DELETE_NONINVASIVE)
        );
        assert_eq!(
            keymap.shortcut_text(cmd::TREE_FILTER_CYCLE_BACKWARD),
            "shift+ctrl+o"
        );
        let mac = Keymap::for_platform(KeyPlatform::Darwin);
        assert_eq!(
            mac.shortcut_text(cmd::TREE_FOLD_OR_UP),
            "option+left/ctrl+left"
        );
        assert_eq!(
            keymap.shortcut_text(cmd::TREE_FOLD_OR_UP),
            "ctrl+left/alt+left"
        );
    }

    #[test]
    fn every_default_key_id_parses() {
        let keymap = Keymap::defaults();
        for binding in keymap.bindings() {
            assert_eq!(
                binding.chords.len(),
                binding.specs.len(),
                "{} has an unparsable default",
                binding.command
            );
        }
        for platform in [KeyPlatform::Darwin, KeyPlatform::Windows, KeyPlatform::Wsl] {
            for binding in Keymap::for_platform(platform).bindings() {
                assert_eq!(binding.chords.len(), binding.specs.len());
            }
        }
    }
}
