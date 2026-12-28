# Design system

The visual language of Octocode's terminal UI: color tokens, glyphs, motion timings, layout patterns and interaction contracts. Every interactive command page and component follows these rules. A test (`test/design-tokens.test.ts`) asserts every token in `THEME_TOKENS` has a row here.

## Color tokens

Tokens are defined in `src/theme/theme-tokens.ts`. Each has a foreground or background slot. Color values accept hex (`#ff0000`), `oklch()`/`okhsl()`, variable references, terminal-default `""`, and 0–255 palette indices.

### Core foreground roles

| Token     | Use for                                      | Example                       |
| --------- | -------------------------------------------- | ----------------------------- |
| `accent`  | Selected items, cursor, logo, primary action | `› selected row`, `› cursor`  |
| `running` | Work in progress                             | `◐ Bash npm test`             |
| `success` | Approved, done, healthy, positive outcome    | `✓ approved`, `● done`        |
| `error`   | Failed, denied, broken, destructive action   | `✗ denied`, `✗ failed`        |
| `warning` | Needs action, waiting, caution               | `⚠ not checked`, `◇ waiting`  |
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

| Token        | Use for                                                               |
| ------------ | --------------------------------------------------------------------- |
| `brandStart` | Brand ramp start: wordmark and banner (fallback: `accent`)            |
| `brandMid`   | Brand ramp middle (fallback: `borderAccent`)                          |
| `brandEnd`   | Brand ramp end (fallback: `mdLink`)                                   |
| `brandGlow`  | Brand highlight: typing cursor and shimmer crest (fallback: `accent`) |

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

Glyphs are defined in `packages/common/src/terminal-design.ts` and mirrored for the native terminal in `crates/octocode-tui/src/theme/glyphs.rs` and `crates/octocode-tui/src/ui/design.rs`. Two state maps exist: `GLYPH` (outcome marks inside a row) and `LIGHT_GLYPH` (the one-cell state light in front of a row). Every mark has a distinct ASCII fallback for non-UTF-8 locales (`LC_ALL=C`).

### State lights (`LIGHT_GLYPH`, one-cell state light; `running` steps `Phase` `◐ ◓ ◑ ◒`)

| Glyph | ASCII | State   | Use for                |
| ----- | ----- | ------- | ---------------------- |
| `○`   | `o`   | pending | Idle, queued           |
| `◐`   | `*`   | running | Working                |
| `◇`   | `?`   | waiting | Needs user input       |
| `●`   | `+`   | done    | Completed successfully |
| `✗`   | `x`   | failed  | Error                  |
| `⊘`   | `#`   | stopped | Cancelled              |

### Outcome marks (`GLYPH`, inside a row's text)

| Glyph | ASCII | State   | Use for                |
| ----- | ----- | ------- | ---------------------- |
| `○`   | `o`   | pending | Idle, queued           |
| `◐`   | `*`   | running | Working                |
| `◇`   | `?`   | waiting | Needs user input       |
| `✓`   | `+`   | done    | Completed successfully |
| `✗`   | `x`   | failed  | Error                  |
| `⊘`   | `#`   | stopped | Cancelled              |

### Structure marks

| Glyph | ASCII | Use for                                                |
| ----- | ----- | ------------------------------------------------------ |
| `●`   | `@`   | Live session or connected server (presence, not state) |
| `✉`   | `=`   | Message                                                |
| `▲`   | `!`   | Warning                                                |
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
| `∴`   | `^`   | `🦀`  | caution | Warning, trade-off    |
| `◆`   | `!`   | `🦈`  | problem | Error, risk           |

### Separators

| Token       | Value | Use for                 |
| ----------- | ----- | ----------------------- |
| `ELLIPSIS`  | `…`   | Truncated text          |
| `SEPARATOR` | `·`   | Between items on a line |

## Motion contract

Timings are defined in `MOTION` in `packages/common/src/terminal-design.ts` and `crates/octocode-tui/src/theme/glyphs.rs`. Every moving surface shares one monotonic wall-clock epoch, steps no faster than 16 Hz, slows to `unfocusedDecorMs` (500ms) when unfocused, and freezes to a distinct still mark under reduced motion or screen readers. An idle screen schedules zero timers and emits zero PTY bytes.

| Timing             | Value  | Use for                                                    |
| ------------------ | ------ | ---------------------------------------------------------- |
| `spinnerMs`        | 120ms  | Shared motion step and phase spinner frame interval        |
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

### Stage-aware loader families

The working border and active indicators select one loader family from `Family` (`crates/octocode-tui/src/theme/glyphs.rs`) so each phase of a turn is legible at a glance:

| Family    | Frames                | ASCII      | Interval | Where used                                        |
| --------- | --------------------- | ---------- | -------- | ------------------------------------------------- |
| `Pulse`   | `· ∙ • ● • ∙`         | `\| / - \` | 140ms    | Waiting for first model token, retry countdowns   |
| `Sparkle` | `· ✦ ✧ ✦`             | `\| / - \` | 160ms    | Streaming assistant reply in the editor border    |
| `Braille` | `⠋ ⠙ ⠹ ⠸ ⠼ ⠴ ⠦ ⠧ ⠇ ⠏` | `\| / - \` | 200ms    | Running tool calls (`BrandRamp` cosine glow loop) |
| `Phase`   | `◐ ◓ ◑ ◒`             | `\| / - \` | 120ms    | Running state light on active rows and checklists |
| `Snake`   | `⠋ ⠙ ⠚ ⠞ ⠖ ⠦ ⠴ ⠲ ⠳ ⠓` | `\| / - \` | 80ms     | Context compaction, background indexing & phases  |

### Animation rules

- **Working border spinner**: walks the OKLCH `BrandRamp` (`brandStart` → `brandMid` → `brandEnd`) along a smooth cosine curve with a soft `brandGlow` crest, hidden for the first `spinnerDelayMs` (200ms) so fast work never flashes.
- **State lights**: shape distinguishes state without color; `Running` steps `Phase` (`◐ ◓ ◑ ◒`, still `◐` in reduced motion), while `Waiting` holds a still amber mark (`◇` / `◐`).
- **Settle glow (`flashMs`)**: fresh `Done` (`✓` / `●`) and `Failed` (`✗`) marks glow toward bright OKLCH tints and ease out quadratically over 450ms (`glowFrameMs` 200ms), then schedule zero frames; `Stopped` (`⊘`) stays quiet in `muted`.
- **Shimmer (`shimmerPeriodMs`)**: a smoothstep OKLCH light band sweeps across active `Thinking…` headers every 120ms (`SHIMMER_FRAME`), synchronized on the shared clock.
- **Startup banner (`bannerRevealMs`)**: one-time 600ms reveal (72% typing trail with `brandGlow` cursor, 28% cos² shimmer sweep) on fresh sessions, then cached statically.
- **Instant navigation**: modal transitions, list scrolling, search jumps, and row selection never animate.

### Smart timeline flows

- **Thinking (`Thinking…` → `Thought for Ns`)**: previews only the latest 2 wrapped tail rows while streaming (`▾ ∴ Thinking…` + dim earlier-row count), then auto-collapses to 1 row (`▸ ∴ Thought for Ns`) on completion; `Ctrl+T` toggles globally and clicking a run toggles that run alone.
- **Read-only batches (`Read & Search`)**: consecutive read/search/fetch calls fold into one group (`◐ Read & Search (1/3 calls)…` with `├─`/`└─` branches while running; `✓ Read & Search (3 calls · 320ms) ▸` collapsed when settled).
- **Turn summary (`Done` / `Failed` / `Cancelled`)**: compact single-row rollup with duration, tool/agent counts, changed files (`3 files (+P −M) · /rewind`), the cache hit rate only when it is low, and open-item warnings (`▲ N open`), shedding optional segments gracefully on narrow widths. Drawn only below a message or tool call of its job (`Endings` in `store/transcript.rs`), so none outlives a compaction.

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

### Spacing & overlay scales

Shared cell scales live in `crates/octocode-tui/src/ui/design.rs`:

- `space::GAP = 2` (between columns, zones and table cells), `space::PAD = 1` (inside frames and diagram boxes), `space::INDENT = 2` (nested/continuation content).
- `Overlay` max widths: `Small = 60` (confirmations, compact prompts), `Medium = 84` (pickers, command menus), `Large = 110` (sessions, full management pages).
- In `ManagePageComponent`: 1-space content indent, muted bold section headings, 3-space wrapped detail indent, maximum 14 visible rows (`MAX_ROWS`), and `<72`-column narrow wrap breakpoint.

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
