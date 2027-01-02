# Components and Overlays

Every visual building block in `octocode-tui` lives under `crates/octocode-tui/src/ui/` and composes from `ui::design` primitives (`state_light`, `tone_token`, `frame_block`, `sep`, `selected_row_style`) and `theme::glyphs`.

## Persistent chrome

| Component         | Source                       | Role                                                                                                                                                                                                                         |
| ----------------- | ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Banner            | `ui/banner.rs`               | Compact startup block: two-row brand wordmark (with one-time reveal animation), identity line, backlog summary, status strip, and top critical warnings. Commits into scrollback with the first settled cell in inline mode. |
| Working row       | `ui/working.rs`              | Active turn status line with spinner (delayed by `SPINNER_DELAY`), live activity label, and elapsed duration. Hidden while idle.                                                                                             |
| Queue strip       | `ui/queue.rs`                | Compact preview of queued steering/follow-up messages above the editor; opens `QueueListLayer` to inspect, reorder, or dequeue.                                                                                              |
| Prompt editor     | `ui/editor.rs`, `ui/editor/` | Multi-line input with bordered chrome, kill-ring (`yank`/`yankPop`), undo stack, prompt history, bracketed paste, image paste, external editor handoff, and live slash/path autocomplete triggers.                           |
| Autocomplete menu | `ui/popup.rs`, `ui/popup/`   | Anchored list above or below the caret for slash commands, argument values, skills, and `@path` completions.                                                                                                                 |
| Footer            | `ui/footer.rs`, `ui/footer/` | Compact bottom strip showing active model, effort/thinking level, permission mode, context use, and host status items.                                                                                                       |

The editor and the most recent output take priority when space is tight. The agent roster below the editor can use up to a third of the screen. Each visible agent occupies one clickable row. Open `/agents` for the full list after a resize or when the roster is clipped.

## Transcript cells

Transcript cells (`crates/octocode-tui/src/ui/cells/`) are cached per `(cell_id, version, width, theme)` inside `Transcript`'s `LayoutCache`:

| Cell type                   | Source                                                     | Rendering behavior                                                                                                                                                                                                                                                                                |
| --------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| User message                | `cells/user.rs`                                            | Left `user_bar` (`▎`) accent, `userMessageBg` tint, wrapped body text, and image/file attachment badges.                                                                                                                                                                                          |
| Assistant message           | `cells/assistant.rs`, `ui/markdown/`                       | Incremental Markdown layout (headings, lists, blockquotes, fenced code with syntax tokens, inline links) and Unicode Mermaid diagrams (`ui/mermaid/`).                                                                                                                                            |
| Thinking block              | `cells/thinking.rs`                                        | Collapsible reasoning section (`▸` / `▾`) styled with `thinkingText`; respects `hideThinkingBlock` and `thinking.toggle`.                                                                                                                                                                         |
| Tool execution              | `cells/tool.rs`, `cells/tool/`, `cells/diff.rs`            | Header with unified state light (`○ ◐ ◇ ● ✗ ⊘`), tool title, optional reason line (`↳`), collapsible output under `⎿` gutter, semantic background (`toolPendingBg` / `toolSuccessBg` / `toolErrorBg`), and unified syntax-tinted diffs (`toolDiffAdded` / `toolDiffRemoved` / `toolDiffContext`). |
| Bash / shell output         | `cells/bash.rs`                                            | ANSI SGR-preserving terminal output block with `bashMode` styling and collapsible truncation.                                                                                                                                                                                                     |
| Notice / error              | `cells/notice.rs`                                          | Single mark per notice mapped through `ui::design::tone_token`; consecutive notices stack tightly without extra blank gaps.                                                                                                                                                                       |
| Activity / summary / report | `cells/summary.rs`, `cells/roles.rs`, `cells/inventory.rs` | Compaction summaries, turn dividers (`✻`), and structured reports.                                                                                                                                                                                                                                |

### Reading a busy transcript

Messages, thinking, reports, and tool cards use the same horizontal padding. Both margins shrink on narrow terminals. The state mark stays visible without color, and a completed checklist item uses a checked box and strikethrough.

| Surface             | Collapsed view                                                                                                          | More detail                                                                                                                         |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Agent               | Latest two visible steps under the current status                                                                       | Use `Ctrl+O` or click the card for instructions and activity. `Ctrl+T` toggles thinking in assistant messages and live agent steps. |
| Plan and tasks      | A checklist shows the completion count and prioritizes a failed or waiting item, followed by running and pending items. | Expand to read the tasks in their original order with details.                                                                      |
| Browser and desktop | The header names the surface and operation. A compact hint identifies the action, target or app.                        | The result area shows returned output. Treat output and screenshots as potentially sensitive.                                       |
| Progress            | A multiline update folds after three rows. Matching host progress and outcome text appear once.                         | Expand for the longer update within the output limit.                                                                               |

## Rich blocks

Every rich block (`crates/octocode-tui/src/ui/rich/`) implements `RichBlock`, rendering visually when supported and falling back to sanitized wrapped plain text (`rich_as_text`) under screen-reader mode:

| Block                      | Source           | Capabilities                                                                                              |
| -------------------------- | ---------------- | --------------------------------------------------------------------------------------------------------- |
| Table                      | `rich/table.rs`  | Column-aligned grid with `mdHeading` header, row wrapping, and `selected_row_style` row highlight.        |
| Chart / column / sparkline | `rich/chart.rs`  | Braille line charts with axes/legends, horizontal and vertical column charts, and inline sparklines.      |
| Gauge                      | `rich/gauge.rs`  | Horizontal progress indicator with ratio clamping and narrow-width label layout.                          |
| Canvas                     | `rich/canvas.rs` | Braille vector canvas with shapes and wide-grapheme-safe text labels.                                     |
| Tree                       | `rich/tree.rs`   | Hierarchical list using `GlyphSet` tree guides (`│  `, `├─ `, `└─ `).                                     |
| Image                      | `rich/image.rs`  | Terminal image protocol rendering (Kitty/iTerm2/half-block fallback) with a bounded FIFO dimension cache. |
| Link                       | `rich/link.rs`   | OSC 8 clickable hyperlink spans with plain fallback when hyperlinks are unsupported.                      |

## Overlay, modal, and picker catalog

All overlays implement `Layer` (`ui/component.rs`) and are built by `ui/modals.rs` from `store.overlay`. Shared list chrome, filtering, scrolling, and framed blocks (`ui::design::frame_block`) live in `ui/modals/list_kit.rs` and `ui/modals/picker.rs`.

| Overlay                        | Source                                                            | Trigger / protocol                                                          |
| ------------------------------ | ----------------------------------------------------------------- | --------------------------------------------------------------------------- |
| Approval dialog                | `modals/approval.rs`                                              | `ui.request` approval (permission / tool authorization)                     |
| Ask dialog                     | `modals/ask.rs`                                                   | `ui.request` multi-question tabbed dialog (`askUser`)                       |
| Generic dialogs                | `modals/dialogs.rs`                                               | `ui.request` select, confirm, input, editor, secret prompts                 |
| Trust prompt                   | `modals/trust.rs`                                                 | `ui.request` workspace folder trust decision                                |
| Session picker                 | `modals/session.rs`, `modals/session/`                            | `ui.request` `pickSession` (`/resume`, named filter, path toggle, preview)  |
| Structured page                | `modals/page.rs`                                                  | `ui.request` `page` (status, warnings, reports, structured lists)           |
| Host panel                     | `modals/panel.rs`                                                 | `panel.lines` (legacy ANSI-rendered feature overlays)                       |
| Model picker                   | `modals/model.rs`                                                 | `PickerLayer` (`ModelPicker`, `/model`, `Ctrl+L`)                           |
| Effort / thinking picker       | `modals/thinking.rs`                                              | `PickerLayer` (`ThinkingPicker`, `/effort`)                                 |
| Fork / tree pickers            | `modals/fork.rs`, `modals/tree.rs`                                | `PickerLayer` (`ForkPicker`, `TreePicker`, `/fork`, `/tree`)                |
| Settings & theme pickers       | `modals/settings.rs`, `modals/theme.rs`, `modals/theme_select.rs` | `PickerLayer` (`SettingsPicker`, `ThemePicker`, `/settings`, `/theme`)      |
| Commands & hotkeys             | `modals/commands.rs`, `modals/hotkeys.rs`                         | `PickerLayer` (`Commands`, `Hotkeys`, `/help`, `/hotkeys`)                  |
| Links picker                   | `modals/links.rs`                                                 | `LinksLayer` (`/links`, keyboard access to all visible URLs and file paths) |
| Queue list                     | `ui/queue.rs` (`QueueListLayer`)                                  | `QueueList` (Up in empty editor when messages are queued)                   |
| Pointer context menu & tooltip | `ui/pointer/paint.rs`                                             | Right-click action menu (`frame_block`) and pointer-dwell tooltip           |

## Command pages

Pages such as `/security`, `/memory` and `/trust` share one layout (`packages/coding-agent/src/theme/manage-page.ts`).

### Page template

Every interactive command page follows the list→detail→action pattern:

1. **Title**: accent bold, prefixed by a border rule line.
2. **Facts**: label/value pairs (muted label, default value), scrollable on overflow.
3. **Actions section** (top): bulk operations. Each action row has a name, detail (what it does), badge (count or state), and tone.
4. **Item sections** (middle): items grouped by state or category. Each row has a name, detail, badge and tone.
5. **Notes** (bottom): flow indication — what happens after a decision, what changes on close.
6. **Footer**: key hints (Enter to review/open, page keys, Escape to close/back).

### Row anatomy

```
› name                    detail                    badge
```

- **Cursor** (`›`): accent color, only on the selected row.
- **Name**: default text, selected row uses accent gradient.
- **Detail**: muted, after the name. On narrow terminals (<72 columns) or long rows, wraps under the name.
- **Badge**: right-aligned, tone-colored (success/warning/error/muted).

### Spacing and sizes

- `space::GAP = 2` (between columns, zones and table cells), `space::PAD = 1` (inside frames and diagram boxes), `space::INDENT = 2` (nested/continuation content).
- `Overlay` max widths: `Small = 60` (confirmations, compact prompts), `Medium = 84` (pickers, command menus), `Large = 110` (sessions, full management pages).
- In `ManagePageComponent`: 1-space content indent, muted bold section headings, 3-space wrapped detail indent, maximum 14 visible rows (`MAX_ROWS`), and `<72`-column narrow wrap breakpoint.

### When to use which UI

| Situation                      | Use                                     | Example                          |
| ------------------------------ | --------------------------------------- | -------------------------------- |
| List of items to review/manage | `showCommandPage` (ManagePageComponent) | `/security`, `/memory`, `/trust` |
| Pick one from a short list     | `ctx.ui.select`                         | Permission mode, priority        |
| Confirm a destructive action   | `confirmAction` via `ctx.ui.select`     | Kill job, discard worktree       |
| Free-form text input           | `ctx.ui.input`                          | Search, rename                   |
| Complex custom layout          | `ctx.ui.custom`                         | Backlog board, harness picker    |
| Session picker                 | `ctx.ui.pickSession`                    | `/resume`                        |

### Keyboard contract

| Key                      | Action                          | Where                              |
| ------------------------ | ------------------------------- | ---------------------------------- |
| `↑`/`↓`                  | Move cursor                     | Every list                         |
| `Enter`                  | Open/review/confirm             | Every list                         |
| `Escape`                 | Close (root) or back (nested)   | Every page                         |
| `PgUp`/`PgDn`            | Scroll facts (when overflowing) | Detail pages                       |
| Row keys (e.g. `a`, `d`) | Row-specific action             | Declared per-row in `PageRow.keys` |

### Mouse contract

Current implementation (`ManagePageComponent`): wheel moves the cursor, click selects a row, double-click opens it. `clickConfirms: false` means a single click never acts on a row.

| Event            | Action                      | Where                 |
| ---------------- | --------------------------- | --------------------- |
| Wheel up/down    | Move cursor (scroll)        | Every scrollable view |
| Click row        | Select (move cursor)        | Every list            |
| Double-click row | Open/review (same as Enter) | Every list            |

### Flow indication

Every page that changes state must tell the user:

1. **Before**: what each action does (in the action row's detail text).
2. **After**: what happened and what happens next (via `say()`).
3. **On close**: what reloads or applies (in the page notes).

Example from `/security`:

- Before: "approve 3 items at current content · 1 needs individual review"
- After: "3 items approved. Close this page to reload and load them."
- On close: "You changed decisions this visit: closing reloads hooks, MCP servers and skills once."
