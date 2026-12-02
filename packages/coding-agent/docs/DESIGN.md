# Design system

The visual language of Octocode's terminal UI: color tokens, glyphs, motion timings, layout patterns and interaction contracts. Every interactive command page and component follows these rules. A test (`test/design-tokens.test.ts`) asserts every token in `THEME_TOKENS` has a row here.

## Color tokens

Tokens are defined in `src/theme/theme-tokens.ts`. Each has a foreground or background slot. Color values accept hex (`#ff0000`), `oklch()`/`okhsl()`, variable references, terminal-default `""`, and 0–255 palette indices.

### Core foreground roles

| Token     | Use for                                      | Example                       |
| --------- | -------------------------------------------- | ----------------------------- |
| `accent`  | Selected items, cursor, logo, primary action | `› selected row`, `› cursor`  |
| `success` | Approved, done, healthy, positive outcome    | `✓ approved`, `◉ done`        |
| `error`   | Failed, denied, broken, destructive action   | `✗ denied`, `⊗ failed`        |
| `warning` | Needs action, waiting, caution               | `⚠ not checked`, `◐ waiting`  |
| `muted`   | Secondary text, details, metadata            | `hook · /path/to/file`        |
| `dim`     | Very subtle text, hashes, timestamps         | `sha256 abc123…`              |
| `text`    | Default body text                            | (terminal default foreground) |

### Border foreground roles

| Token          | Use for                                |
| -------------- | -------------------------------------- |
| `border`       | Normal borders, rule lines             |
| `borderAccent` | Highlighted borders, focused component |
| `borderMuted`  | Subtle borders, inactive separators    |

### Scrollbar foreground roles

| Token            | Use for                    | Fallback |
| ---------------- | -------------------------- | -------- |
| `scrollbarTrack` | Fullscreen scrollbar track | `muted`  |
| `scrollbarThumb` | Fullscreen scrollbar thumb | `text`   |

### Message foreground roles

| Token                | Use for                                        |
| -------------------- | ---------------------------------------------- |
| `thinkingText`       | Thinking block text                            |
| `searchMatchText`    | Search match text and current-match background |
| `userMessageText`    | User message text                              |
| `customMessageText`  | Custom message text (hook-injected)            |
| `customMessageLabel` | Custom message type label                      |

### Tool foreground roles

| Token        | Use for                               | Fallback |
| ------------ | ------------------------------------- | -------- |
| `toolTitle`  | Tool execution box title              | —        |
| `toolOutput` | Tool execution box output text        | —        |
| `toolReason` | Line under a tool call explaining why | `muted`  |

### Markdown foreground roles

| Token               | Use for                       |
| ------------------- | ----------------------------- |
| `mdHeading`         | Markdown heading text         |
| `mdLink`            | Markdown link text            |
| `mdLinkUrl`         | Markdown link URL             |
| `mdCode`            | Markdown inline code          |
| `mdCodeBlock`       | Markdown code block content   |
| `mdCodeBlockBorder` | Markdown code block fences    |
| `mdQuote`           | Markdown blockquote text      |
| `mdQuoteBorder`     | Markdown blockquote border    |
| `mdHr`              | Markdown horizontal rule      |
| `mdListBullet`      | Markdown list bullets/numbers |

### Diff foreground roles

| Token             | Use for                     |
| ----------------- | --------------------------- |
| `toolDiffAdded`   | Added lines in tool diffs   |
| `toolDiffRemoved` | Removed lines in tool diffs |
| `toolDiffContext` | Context lines in tool diffs |

### Syntax highlighting foreground roles

| Token               | Use for         |
| ------------------- | --------------- |
| `syntaxComment`     | Comments        |
| `syntaxKeyword`     | Keywords        |
| `syntaxFunction`    | Function names  |
| `syntaxVariable`    | Variable names  |
| `syntaxString`      | String literals |
| `syntaxNumber`      | Number literals |
| `syntaxType`        | Type names      |
| `syntaxOperator`    | Operators       |
| `syntaxPunctuation` | Punctuation     |

### Thinking level foreground roles

| Token             | Use for                                                |
| ----------------- | ------------------------------------------------------ |
| `thinkingOff`     | Thinking level border: off                             |
| `thinkingMinimal` | Thinking level border: minimal                         |
| `thinkingLow`     | Thinking level border: low                             |
| `thinkingMedium`  | Thinking level border: medium                          |
| `thinkingHigh`    | Thinking level border: high                            |
| `thinkingXhigh`   | Thinking level border: xhigh                           |
| `thinkingMax`     | Thinking level border: max (fallback: `thinkingXhigh`) |

### Mode foreground roles

| Token      | Use for                          |
| ---------- | -------------------------------- |
| `bashMode` | Editor border color in bash mode |

### Brand foreground roles

| Token        | Use for                                                                     |
| ------------ | --------------------------------------------------------------------------- |
| `brandStart` | Brand ramp start: wordmark, banner and working spinner (fallback: `accent`) |
| `brandMid`   | Brand ramp middle (fallback: `borderAccent`)                                |
| `brandEnd`   | Brand ramp end (fallback: `mdLink`)                                         |
| `brandGlow`  | Brand highlight: typing cursor and shimmer crest (fallback: `accent`)       |

### Background roles

| Token             | Use for                                        | Fallback     |
| ----------------- | ---------------------------------------------- | ------------ |
| `selectedBg`      | Selected row background                        | —            |
| `searchMatchBg`   | Search match background and current-match text | `selectedBg` |
| `userMessageBg`   | User message block background                  | —            |
| `customMessageBg` | Custom message block background                | —            |
| `toolPendingBg`   | Tool execution box (pending state)             | —            |
| `toolSuccessBg`   | Tool execution box (success state)             | —            |
| `toolErrorBg`     | Tool execution box (error state)               | —            |

## Glyph contract

Glyphs are defined in `packages/tui/src/tokens/design.ts`. Two maps exist: `GLYPH` (outcome marks inside a row) and `LIGHT_GLYPH` (the one-cell state light in front of a row). ASCII fallbacks exist for non-UTF-8 locales.

### State lights (`LIGHT_GLYPH`, one-cell circle, never animated)

| Glyph | ASCII | State   | Use for                |
| ----- | ----- | ------- | ---------------------- |
| `○`   | `o`   | pending | Idle, queued           |
| `⏺`   | `*`   | running | Working                |
| `◐`   | `?`   | waiting | Needs user input       |
| `◉`   | `+`   | done    | Completed successfully |
| `⊗`   | `x`   | failed  | Error                  |
| `⊘`   | `#`   | stopped | Cancelled              |

### Outcome marks (`GLYPH`, inside a row's text)

| Glyph | ASCII | State   | Use for                |
| ----- | ----- | ------- | ---------------------- |
| `○`   | `o`   | pending | Idle, queued           |
| `⏺`   | `*`   | running | Working                |
| `◇`   | `?`   | waiting | Needs user input       |
| `✓`   | `+`   | done    | Completed successfully |
| `✗`   | `x`   | failed  | Error                  |
| `◼`   | `#`   | stopped | Cancelled              |

### Structure marks

| Glyph | ASCII | Use for                                                |
| ----- | ----- | ------------------------------------------------------ |
| `●`   | `@`   | Live session or connected server (presence, not state) |
| `✉`   | `=`   | Message                                                |
| `⚠`   | `!`   | Warning                                                |
| `✻`   | `~`   | Turn                                                   |
| `▸`   | `>`   | Collapsed                                              |
| `▾`   | `v`   | Expanded                                               |
| `›`   | `>`   | Cursor                                                 |
| `⎿`   | `     | `                                                      | Gutter   |
| `↳`   | `L`   | Reason line                                            |
| `▸`   | `>`   | Note line (leads a line of notes under a card)         |
| `→`   | `->`  | State change, question answer                          |
| `▎`   | `     | `                                                      | User bar |

### Tone marks

| Glyph | ASCII | Emoji | Tone    | Use for               |
| ----- | ----- | ----- | ------- | --------------------- |
| `≋`   | `~`   | `🐚`  | calm    | Good news, plain note |
| `▲`   | `^`   | `🦀`  | caution | Warning, trade-off    |
| `◆`   | `!`   | `🦈`  | problem | Error, risk           |

### Separators

| Token       | Value | Use for                 |
| ----------- | ----- | ----------------------- |
| `ELLIPSIS`  | `…`   | Truncated text          |
| `SEPARATOR` | `·`   | Between items on a line |

## Motion contract

Timings are defined in `MOTION` in `packages/tui/src/tokens/design.ts`. The working spinner is the one loop on screen; a running state light steps its colour along a green ramp at the same cadence. Everything else is still.

| Timing             | Value  | Use for                                                    |
| ------------------ | ------ | ---------------------------------------------------------- |
| `spinnerMs`        | 200ms  | Working line spinner frame interval                        |
| `spinnerDelayMs`   | 200ms  | Delay before showing a spinner (avoids flash on fast work) |
| `shimmerPeriodMs`  | 2000ms | Thinking label light band sweep                            |
| `flashMs`          | 450ms  | Just-finished mark glow duration                           |
| `glowFrameMs`      | 200ms  | Frame interval of the done flash                           |
| `unfocusedDecorMs` | 500ms  | Decoration step when terminal is unfocused                 |
| `fadeMs`           | 240ms  | Color state change (editor border tone)                    |
| `fadeFrameMs`      | 40ms   | Frame interval for a fade                                  |
| `bannerFrameMs`    | 64ms   | Frame interval of the one-time banner reveal               |
| `bannerRevealMs`   | 600ms  | Longest the banner reveal may run                          |
| `tickMs`           | 1000ms | Elapsed-time counter interval                              |

### Animation rules

- **Spinner**: only on the working line (or phase line). Never on a page row, badge or button.
- **State lights**: shape distinguishes state, colour reinforces it. Only a running light moves: its colour steps up a green ramp (never brighter then dimmer) every `spinnerMs`, and holds solid green in reduced motion. A just-finished light settles from bright to its green once over `flashMs`.
- **Fade**: for state changes that should be noticed (editor border tone, badge changing from warning to success).
- **Flash**: for just-completed actions (a row that was just approved).
- **Shimmer**: for thinking/streaming text.
- **No breathing or pulsing**: a waiting mark is a still yellow `◐`.
- **No animation**: on page transitions, list scrolling, or row selection. These are instant.

## Layout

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

### Spacing

No numeric spacing scale. Current conventions in `ManagePageComponent`:

- 1-space indent before content.
- Section headings: muted bold, no indent.
- Row detail indent: 3 spaces when wrapped.
- Name column cap: `max(24, floor(width/3))`.
- Maximum visible rows: 14 (`MAX_ROWS`).
- Narrow breakpoint: <72 columns (detail wraps under the name).

### Column layout

`columns.ts` provides `columnRows()` for aligned text columns. Options: `width`, `gap`, `indent`, `right`, `min`, `flex`.

## Interaction contract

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

Planned (not yet implemented):

| Event            | Action                        | Where           |
| ---------------- | ----------------------------- | --------------- |
| Click action row | Run action                    | Actions section |
| Right-click row  | Show context actions (if any) | Detail pages    |

### Flow indication

Every page that changes state must tell the user:

1. **Before**: what each action does (in the action row's detail text).
2. **After**: what happened and what happens next (via `say()`).
3. **On close**: what reloads or applies (in the page notes).

Example from `/security`:

- Before: "approve 3 items at current content · 1 needs individual review"
- After: "3 items approved. Close this page to reload and load them."
- On close: "You changed decisions this visit: closing reloads hooks, MCP servers and skills once."
