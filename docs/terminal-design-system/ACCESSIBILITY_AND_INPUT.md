# Accessibility and Input

Accessibility rules live in one place (`crates/octocode-tui/src/ui/accessibility.rs`) and keybindings live in one data-driven keymap (`crates/octocode-tui/src/keymap.rs`). Every component reads `Ctx` flags rather than inspecting environment variables directly.

## Accessibility modes and contracts

| Mode / flag              | Controlled by                                                   | Effect across all surfaces                                                                                                                                                                                                                                                                                                                        |
| ------------------------ | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Screen-reader mode       | `terminal.screenReader` (`host.meta.settings`)                  | Disables all motion (`motion_allowed = false`), disables pointer-over highlights and tooltips (`hover_allowed = false`, `tooltip_allowed = false`), replaces icon-only cues with explicit words (such as `working:`, `context N%`), and projects every `RichBlock` through `text_rows()` as sanitized wrapped plain text (`rich_as_text = true`). |
| Reduced motion           | `terminal.reduceMotion` (`host.meta.settings`)                  | Stops spinners, banner reveal, and settle glows (`motion_allowed = false`); state lights render in their settled static color immediately.                                                                                                                                                                                                        |
| Unfocused terminal       | Terminal focus-in / focus-out events                            | Keeps essential work readable while slowing decorative motion to `UNFOCUSED_DECOR` (500 ms) and suppressing tooltips (`tooltip_allowed` requires `ctx.focused`).                                                                                                                                                                                  |
| `NO_COLOR` / `TERM=dumb` | Environment (`color_mode.rs`), overridden only by `FORCE_COLOR` | Strips all ANSI color escapes; preserves `BOLD`, `DIM`, `UNDERLINED`, and switches `ui::design::selected_row_style` to `Modifier::REVERSED` so active selections remain unmistakable.                                                                                                                                                             |
| ASCII locale             | Non-UTF-8 `LC_ALL` / `LC_CTYPE` / `LANG` (`glyphs.rs`)          | Swaps every border, state light, cursor, disclosure arrow, spinner, and tree guide to its paired ASCII character.                                                                                                                                                                                                                                 |
| Severity & state clarity | `ui::design` + `status-report-line.ts`                          | Status never relies on color alone: distinct shapes (`○ ◐ ◇ ● ✗ ⊘`) and explicit words (`ERROR`, `WARNING`) accompany tone colors.                                                                                                                                                                                                                |

## Exhaustive keyboard parity for pointer targets

A pointer-only action is treated as a design defect. `crates/octocode-tui/src/ui/accessibility.rs` maps every interactive `Target` variant exhaustively so adding a new clickable target requires naming its keyboard equivalent:

| Interactive target                | Keyboard route                                                                    |
| --------------------------------- | --------------------------------------------------------------------------------- |
| Transcript scroll & scrollbar     | `tui.altScreen.pageUp`, `pageDown`, `halfPageUp`, `halfPageDown`, `top`, `bottom` |
| Jump-to-bottom pill               | `tui.altScreen.bottom`                                                            |
| Tool / bash cell toggle           | `app.tools.expand`                                                                |
| Thinking block toggle             | `app.thinking.toggle`                                                             |
| Clickable link or file reference  | `/links` (`LinksLayer`)                                                           |
| Editor caret placement            | `tui.editor.cursorLeft`, `cursorRight`, `cursorUp`, `cursorDown`                  |
| Autocomplete menu item            | `tui.select.up`, `down`, `tui.input.tab`                                          |
| Modal / picker / context menu row | `tui.select.up`, `down`, `tui.select.confirm`                                     |
| Ask dialog question tabs          | `app.ask.next`, `app.ask.previous`                                                |
| Scrollable layer body             | `tui.select.up`, `down`, `pageUp`, `pageDown`                                     |
| Queued message preview            | `tui.editor.cursorUp` (opens queue list), `app.message.dequeue`                   |
| Clickable agent widget row        | `/agents`                                                                         |

## Keymap contexts

`crates/octocode-tui/src/keymap.rs` resolves `(KeyContext, chord) -> command id` from platform-aware defaults plus user overrides supplied in `host.meta.keybindings`:

| Context      | Scope                           | Representative commands                                                                                                                                                                                                                                                 |
| ------------ | ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Global`     | Always active after layers pass | `app.interrupt`, `app.clear`, `app.exit`, `app.suspend`, `app.model.select`, `app.model.cycleForward`/`Backward`, `app.thinking.cycle`, `app.tools.expand`, `app.thinking.toggle`, `app.permission.cycle`, `app.message.copy`, `app.session.new`/`resume`/`tree`/`fork` |
| `Editor`     | Prompt input box                | Cursor motion, word/line edits, kill-ring (`yank`, `yankPop`), `undo`, `historyPrevious`/`Next`, `submit`, `newLine`, `tab`, `app.editor.external`, `app.clipboard.pasteImage`                                                                                          |
| `List`       | Popups, pickers, dialogs        | `tui.select.up`/`down`/`pageUp`/`pageDown`/`home`/`end`/`confirm`/`cancel`                                                                                                                                                                                              |
| `Transcript` | Fullscreen scroll and search    | `pageUp`/`Down`, `halfPageUp`/`Down`, `lineUp`/`Down`, `previousPrompt`/`nextPrompt`, `search`/`searchNext`/`searchPrevious`/`searchClose`, `top`/`bottom`, `toggleMouse`                                                                                               |
| `Dialog`     | Multi-question ask dialog       | `app.ask.next`, `app.ask.previous`, `app.ask.toggle`                                                                                                                                                                                                                    |
| `Picker`     | Specialized pickers             | `app.thinking.save`, `app.session.toggleNamedFilter`, `app.session.togglePath`                                                                                                                                                                                          |

### Key encoding and display

- Supports Kitty keyboard protocol (CSI-u, event types including `release+...` chords) alongside legacy ANSI escapes and Windows/WSL platform defaults (`KeyPlatform`).
- `Keymap::shortcut_text` formats user-facing hints consistently (`option` for `alt` on macOS, `esc`, lowercase keys, `unbound` when cleared).
