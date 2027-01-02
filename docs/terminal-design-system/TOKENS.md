# Tokens, Glyphs, and Motion

Every color, glyph, gradient, and animation interval in `octocode-tui` comes from a closed, shared set defined in `crates/octocode-tui/src/theme/` and exposed through `crates/octocode-tui/src/ui/design.rs`.

## Semantic color tokens

`packages/coding-agent/src/theme/theme-tokens.ts` defines every token, and the terminal UI mirrors them in `crates/octocode-tui/src/theme/tokens.rs`. A token colors text, except the ones whose name ends in `Bg`, which color the cells behind it. A theme may leave out a token with a fallback. A value is a hex color, `oklch()`, `okhsl()`, a palette index from 0 to 255, the name of a theme variable, or `""` for the terminal's own color.

| Token                | Use for                                                                                                                                         | Fallback        |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| `accent`             | Selected items, cursor, logo, primary action                                                                                                    | —               |
| `running`            | Work in progress                                                                                                                                | `accent`        |
| `success`            | Approved, done, healthy, positive outcome                                                                                                       | —               |
| `error`              | Failed, denied, broken, destructive action                                                                                                      | —               |
| `warning`            | Needs action, waiting, caution                                                                                                                  | —               |
| `muted`              | Secondary text, details, metadata                                                                                                               | —               |
| `dim`                | Very subtle text, hashes, timestamps                                                                                                            | —               |
| `text`               | Default body text                                                                                                                               | —               |
| `border`             | Normal borders, rule lines                                                                                                                      | —               |
| `borderAccent`       | Highlighted borders, focused component                                                                                                          | —               |
| `borderMuted`        | Subtle borders, inactive separators                                                                                                             | —               |
| `scrollbarTrack`     | Fullscreen scrollbar track                                                                                                                      | `muted`         |
| `scrollbarThumb`     | Fullscreen scrollbar thumb                                                                                                                      | `text`          |
| `thinkingText`       | Thinking block text                                                                                                                             | —               |
| `searchMatchText`    | Search match text and current-match background                                                                                                  | `text`          |
| `userMessageText`    | User message text                                                                                                                               | —               |
| `customMessageText`  | Custom message text (hook-injected)                                                                                                             | —               |
| `customMessageLabel` | Custom message type label                                                                                                                       | —               |
| `toolTitle`          | Tool execution box title                                                                                                                        | —               |
| `toolOutput`         | Tool execution box output text                                                                                                                  | —               |
| `toolReason`         | Line under a tool call explaining why                                                                                                           | `muted`         |
| `mdHeading`          | Markdown heading text                                                                                                                           | —               |
| `mdLink`             | Markdown link text                                                                                                                              | —               |
| `mdLinkUrl`          | Markdown link URL                                                                                                                               | —               |
| `mdCode`             | Markdown inline code                                                                                                                            | —               |
| `mdCodeBlock`        | Markdown code block content                                                                                                                     | —               |
| `mdCodeBlockBorder`  | Markdown code block fences                                                                                                                      | —               |
| `mdQuote`            | Markdown blockquote text                                                                                                                        | —               |
| `mdQuoteBorder`      | Markdown blockquote border                                                                                                                      | —               |
| `mdHr`               | Markdown horizontal rule                                                                                                                        | —               |
| `mdListBullet`       | Markdown list bullets/numbers                                                                                                                   | —               |
| `toolDiffAdded`      | Added lines in tool diffs                                                                                                                       | —               |
| `toolDiffRemoved`    | Removed lines in tool diffs                                                                                                                     | —               |
| `toolDiffContext`    | Context lines in tool diffs                                                                                                                     | —               |
| `syntaxComment`      | Comments                                                                                                                                        | —               |
| `syntaxKeyword`      | Keywords                                                                                                                                        | —               |
| `syntaxFunction`     | Function names                                                                                                                                  | —               |
| `syntaxVariable`     | Variable names                                                                                                                                  | —               |
| `syntaxString`       | String literals                                                                                                                                 | —               |
| `syntaxNumber`       | Number literals                                                                                                                                 | —               |
| `syntaxType`         | Type names                                                                                                                                      | —               |
| `syntaxOperator`     | Operators                                                                                                                                       | —               |
| `syntaxPunctuation`  | Punctuation                                                                                                                                     | —               |
| `thinkingOff`        | Thinking level border: off                                                                                                                      | —               |
| `thinkingMinimal`    | Thinking level border: minimal                                                                                                                  | —               |
| `thinkingLow`        | Thinking level border: low                                                                                                                      | —               |
| `thinkingMedium`     | Thinking level border: medium                                                                                                                   | —               |
| `thinkingHigh`       | Thinking level border: high                                                                                                                     | —               |
| `thinkingXhigh`      | Thinking level border: xhigh                                                                                                                    | —               |
| `thinkingMax`        | Thinking level border: max                                                                                                                      | `thinkingXhigh` |
| `bashMode`           | Editor border and label while you type a `!` shell line, and the `!` mark of its transcript row: full-strength neutral ink, never a state color | —               |
| `brandStart`         | Brand ramp start: wordmark and banner                                                                                                           | `accent`        |
| `brandMid`           | Brand ramp middle                                                                                                                               | `borderAccent`  |
| `brandEnd`           | Brand ramp end                                                                                                                                  | `mdLink`        |
| `brandGlow`          | Brand highlight: typing cursor and shimmer crest                                                                                                | `accent`        |
| `selectedBg`         | Selected row background                                                                                                                         | —               |
| `searchMatchBg`      | Search match background and current-match text                                                                                                  | `selectedBg`    |
| `userMessageBg`      | User message block background                                                                                                                   | —               |
| `customMessageBg`    | Custom message block background                                                                                                                 | —               |
| `toolPendingBg`      | Tool execution box (pending state)                                                                                                              | —               |
| `toolSuccessBg`      | Tool execution box (success state)                                                                                                              | —               |
| `toolErrorBg`        | Tool execution box (error state)                                                                                                                | —               |

### Built-in themes

Theme JSON palettes live in `packages/coding-agent/src/theme/`: `octocode-dark`, `octocode-light`, `octocode-colorblind`, `octocode-colorblind-light`, `octocode-ansi`, `dark`, and `light`. The host sends the resolved theme payload in `host.meta` and `theme.set`.

## Color capability and degradation

`crates/octocode-tui/src/theme/color_mode.rs` resolves one of four modes (`TrueColor`, `Ansi256`, `Ansi16`, `NoColor`):

1. `FORCE_COLOR` (set and not `0` or `false`) overrides `NO_COLOR`.
2. `NO_COLOR`, `OCTOCODE_NO_COLOR`, or `TERM=dumb` selects `NoColor`: all color escape sequences are stripped while structural attributes (`BOLD`, `DIM`, `REVERSED`, `UNDERLINED`) remain active.
3. Under `NoColor` (or whenever `selectedBg` resolves to `Color::Reset`), `ui::design::selected_row_style` switches to `Modifier::REVERSED` so active list rows, tabs, table selections, and pills remain clearly visible.
4. `TrueColor` RGB values degrade perceptually to the nearest 256-color palette index in `Ansi256` or nearest ANSI-16 color in `Ansi16`. Multiplexers (`tmux`, `screen`) advertise truecolor only when `COLORTERM` or `TERM=*-direct` explicitly signals it.

## OKLCH gradients and brand ramp

`crates/octocode-tui/src/theme/oklab.rs` and `effects.rs` compute perceptual OKLCH gradients (`Linear` and `Center` shapes), quantized to 8 steps and cached on `Theme` construction so per-frame painting is a direct table lookup:

- **Blending gate:** Gradients run only in `TrueColor` and `Ansi256`; `Ansi16` and `NoColor` fall back cleanly to flat token styles.
- **Brand ramp:** Derived from `brandStart`, `brandMid`, `brandEnd`, and `brandGlow`, used by the startup wordmark, brand spinner, and primary highlight rules.
- **No brightness pulsing:** Running and settled states use smooth color ramps rather than flashing brightness pulses.

## Unified state lights and semantic tones

Every surface (footer, transcript cells, working row, agent widgets, trees, pickers) uses the exact same state light and semantic token through `ui::design::state_light` and `ui::design::state_token`:

A row's own state uses the light; a finished result inside a row uses the outcome mark. `theme/state.rs` owns both.

| State   | Light | Outcome | ASCII | Semantic token | Behavior                                                 |
| ------- | ----- | ------- | ----- | -------------- | -------------------------------------------------------- |
| Pending | `○`   | `○`     | `o`   | `dim`          | Still                                                    |
| Running | `◐`   | `◐`     | `*`   | `running`      | The half circle turns (`◐ ◓ ◑ ◒`) when motion is allowed |
| Waiting | `◇`   | `◇`     | `?`   | `warning`      | Still: it needs you                                      |
| Done    | `●`   | `✓`     | `+`   | `success`      | Short settle glow, then steady                           |
| Failed  | `✗`   | `✗`     | `x`   | `error`        | One short flare, then steady                             |
| Stopped | `⊘`   | `⊘`     | `#`   | `muted`        | Still                                                    |

A group shows its worst call: a settled `Read & Search` row is failed when one call failed, else stopped when one stopped, and counts those calls beside its name.

Protocol tones (`Tone`, `StatusTone`) map through `ui::design::tone_token`, `status_tone_token`, and `tone_str_token` so every notice, badge, and status pill speaks the same color language.

## Glyphs and ASCII fallback

`crates/octocode-tui/src/theme/glyphs.rs` selects ASCII marks when `OCTOCODE_ASCII` is on, when `TERM=dumb`, or when `LC_ALL`, `LC_CTYPE` or `LANG` names a non-UTF-8 locale (an empty locale keeps UTF-8 so containers and SSH sessions retain Unicode marks). Every mark has a paired ASCII stand-in:

| Role            | Unicode                    | ASCII                 | Usage                                               |
| --------------- | -------------------------- | --------------------- | --------------------------------------------------- |
| Separator       | `·`                        | `\|`                  | Joining metadata items through `ui::design::sep`    |
| Box borders     | `╭ ╮ ╰ ╯ ─ │`              | `+ + + + - \|`        | Framed overlays through `ui::design::frame_block`   |
| List cursor     | `›`                        | `>`                   | Active row marker in lists and menus                |
| Disclosure      | `▸` / `▾`                  | `>` / `v`             | Collapsed / expanded tool and thinking cells        |
| Gutter / reason | `⎿` / `↳`                  | `\|` / `L`            | Tool output gutter and tool reason line             |
| User accent     | `▎`                        | `\|`                  | Left accent marker on user prompt cells             |
| Warning         | `▲`                        | `!`                   | Warning notices and badges                          |
| Tree guides     | `│  ` `├─ ` `└─ `          | `\|  ` `+- ` `` `- `` | Session tree and nested agent views                 |
| Search & caret  | `⌕` / `▏`                  | `?` / `\|`            | Filter inputs and text cursors                      |
| Spinner         | 10-frame Braille (`⠋`…`⠏`) | `\| / - \`            | The model thinking or writing                       |
| Orbit           | 8-frame Braille (`⣾`…`⣷`)  | `\| / - \`            | Running tools, waits and subagent rows              |
| Presence        | `●`                        | `@`                   | Live session or connected server; not a state       |
| Message         | `✉`                        | `=`                   | A message between agents                            |
| Turn            | `✻`                        | `~`                   | Turn divider                                        |
| Change          | `→`                        | `->`                  | State change, answer to a question                  |
| Calm note       | `≋`                        | `~`                   | Good news or a plain note; `🐚` with emoji marks on |
| Caution note    | `∴`                        | `^`                   | Warning or trade-off; `🦀` with emoji marks on      |
| Problem note    | `◆`                        | `!`                   | Error or risk; `🦈` with emoji marks on             |

## Motion tokens

All animation cadences are centralized in `crates/octocode-tui/src/theme/glyphs.rs`:

| Token             | Duration | Purpose                                                                     |
| ----------------- | -------- | --------------------------------------------------------------------------- |
| `MOTION_STEP`     | 120 ms   | The one step of every spinner, light and shimmer, so their redraws coincide |
| `SPINNER_DELAY`   | 200 ms   | Grace window before showing a spinner (avoids flicker on fast ops)          |
| `FLASH`           | 450 ms   | Ease-out quadratic glow after an item finishes (`settle()`)                 |
| `GLOW_FRAME`      | 240 ms   | Step interval during the settle glow                                        |
| `FADE_IN`         | 240 ms   | Fade-in of a transcript cell added live                                     |
| `TOAST_CONFIRM`   | 1000 ms  | A flash that confirms an action                                             |
| `TOAST_HINT`      | 4000 ms  | A flash that explains something                                             |
| `TOAST_ERROR`     | 5000 ms  | A flash that reports a failure                                              |
| `UNFOCUSED_DECOR` | 500 ms   | Slowed cadence for decorative motion when the terminal loses focus          |
| `WAITING_STEP`    | 600 ms   | Decoration while the session only waits on background work                  |
| `BANNER_REVEAL`   | 600 ms   | One-time startup wordmark reveal                                            |
| `BANNER_FRAME`    | 64 ms    | Step of the wordmark reveal                                                 |

When reduced motion or screen-reader mode is active (`!motion_allowed(ctx)`), all motion returns `next_frame_in = None` and renders its static settled form immediately.

### Spinner families

Each phase of a turn has its own spinner (`Family` in `crates/octocode-tui/src/theme/glyphs.rs`), so the kind of work shows at a glance:

| Family    | Frames                | ASCII      | Interval | Where used                                                      |
| --------- | --------------------- | ---------- | -------- | --------------------------------------------------------------- |
| `Braille` | `⠋ ⠙ ⠹ ⠸ ⠼ ⠴ ⠦ ⠧ ⠇ ⠏` | `\| / - \` | 120ms    | The model thinking or writing; running tool rows of a checklist |
| `Orbit`   | `⣾ ⣽ ⣻ ⢿ ⡿ ⣟ ⣯ ⣷`     | `\| / - \` | 120ms    | Running tools, waits and subagent rows                          |
| `Pulse`   | `· ∙ • ● • ∙`         | `\| / - \` | 120ms    | Retry countdowns                                                |
| `Phase`   | `◐ ◓ ◑ ◒`             | `\| / - \` | 120ms    | Running state light on active rows and checklists               |
| `Snake`   | `⠋ ⠙ ⠚ ⠞ ⠖ ⠦ ⠴ ⠲ ⠳ ⠓` | `\| / - \` | 120ms    | Context compaction, loading saved output                        |

### Timings of the TypeScript surfaces

Text drawn by the host, such as hook and loader rows, takes its timings from `MOTION` in `packages/common/src/terminal-design.ts`:

| Timing             | Value   | Use for                                                    |
| ------------------ | ------- | ---------------------------------------------------------- |
| `spinnerMs`        | 120 ms  | Shared motion step and phase spinner frame interval        |
| `spinnerDelayMs`   | 200 ms  | Delay before showing a spinner (avoids flash on fast work) |
| `shimmerPeriodMs`  | 2000 ms | Thinking label light band sweep                            |
| `flashMs`          | 450 ms  | Just-finished mark glow duration                           |
| `glowFrameMs`      | 200 ms  | Frame interval of the done flash                           |
| `unfocusedDecorMs` | 500 ms  | Decoration step when terminal is unfocused                 |
| `fadeMs`           | 240 ms  | Color state change (editor border tone)                    |
| `fadeFrameMs`      | 40 ms   | Frame interval for a fade                                  |
| `bannerFrameMs`    | 64 ms   | Frame interval of the one-time banner reveal               |
| `bannerRevealMs`   | 600 ms  | Longest the banner reveal may run                          |
| `tickMs`           | 1000 ms | Elapsed-time counter interval                              |
