# Tokens, Glyphs, and Motion

Every color, glyph, gradient, and animation interval in `octocode-tui` comes from a closed, shared set defined in `crates/octocode-tui/src/theme/` and exposed through `crates/octocode-tui/src/ui/design.rs`.

## Semantic color tokens

The token registry (`crates/octocode-tui/src/theme/tokens.rs`) defines foreground and background roles aligned with `packages/coding-agent/src/theme/theme-tokens.ts`. Optional tokens resolve to a single-hop fallback in the same slot so themes never leave a surface unstyled.

| Group | Tokens (slot / fallback) |
| --- | --- |
| Core chrome & text | `accent`, `text`, `muted`, `dim`, `border`, `borderAccent`, `borderMuted`, `scrollbarTrack` (→ `muted`), `scrollbarThumb` (→ `text`) |
| Semantic status | `success`, `warning`, `error`, `thinkingText`, `bashMode` |
| Selection & search | `selectedBg` (bg), `searchMatchBg` (bg → `selectedBg`), `searchMatchText` (fg → `text`) |
| Messages & tools | `userMessageBg` (bg), `userMessageText`, `customMessageBg` (bg), `customMessageText`, `customMessageLabel`, `toolPendingBg` (bg), `toolSuccessBg` (bg), `toolErrorBg` (bg), `toolTitle`, `toolOutput`, `toolReason` (→ `muted`) |
| Markdown | `mdHeading`, `mdLink`, `mdLinkUrl`, `mdCode`, `mdCodeBlock`, `mdCodeBlockBorder`, `mdQuote`, `mdQuoteBorder`, `mdHr`, `mdListBullet` |
| Diff & syntax | `toolDiffAdded`, `toolDiffRemoved`, `toolDiffContext`, `syntaxComment`, `syntaxKeyword`, `syntaxFunction`, `syntaxVariable`, `syntaxString`, `syntaxNumber`, `syntaxType`, `syntaxOperator`, `syntaxPunctuation` |
| Effort / thinking levels | `thinkingOff`, `thinkingMinimal`, `thinkingLow`, `thinkingMedium`, `thinkingHigh`, `thinkingXhigh`, `thinkingMax` (→ `thinkingXhigh`) |
| Brand gradient | `brandStart` (→ `accent`), `brandMid` (→ `borderAccent`), `brandEnd` (→ `mdLink`), `brandGlow` (→ `accent`) |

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

| State | Unicode | ASCII | Semantic token | Behavior |
| --- | --- | --- | --- | --- |
| Pending / queued | `○` | `o` | `dim` | Still |
| Running | `⏺` | `*` | `success` | Animated green ramp when motion is allowed |
| Waiting (needs input) | `◐` | `?` | `warning` | Still attention state |
| Done | `◉` | `+` | `success` | Short settle glow (450 ms) fading to steady `success` |
| Failed | `⊗` | `x` | `error` | Still |
| Stopped | `⊘` | `#` | `error` | Still |

Protocol tones (`Tone`, `StatusTone`) map through `ui::design::tone_token`, `status_tone_token`, and `tone_str_token` so every notice, badge, and status pill speaks the same color language.

## Glyphs and ASCII fallback

`crates/octocode-tui/src/theme/glyphs.rs` detects non-UTF-8 locales from `LC_ALL`, `LC_CTYPE`, and `LANG` (empty locale keeps UTF-8 so containers and SSH sessions retain Unicode marks). Every mark has a paired ASCII stand-in:

| Role | Unicode | ASCII | Usage |
| --- | --- | --- | --- |
| Separator | ` · ` | ` \| ` | Joining metadata items through `ui::design::sep` |
| Box borders | `╭ ╮ ╰ ╯ ─ │` | `+ + + + - \|` | Framed overlays through `ui::design::frame_block` |
| List cursor | `›` | `>` | Active row marker in lists and menus |
| Disclosure | `▸` / `▾` | `>` / `v` | Collapsed / expanded tool and thinking cells |
| Gutter / reason | `⎿` / `↳` | `\|` / `>` | Tool output gutter and tool reason line |
| User accent | `▎` | `\|` | Left accent marker on user prompt cells |
| Outcome marks | `✓` `✗` `◼` `⚠` | `+` `x` `#` `!` | Completion, failure, stop, warning indicators |
| Tree guides | `│  ` `├─ ` `└─ ` | `\|  ` `+- ` `` `- `` | Session tree and nested agent views |
| Search & caret | `⌕` / `▏` | `/` / `_` | Filter inputs and text cursors |
| Spinner | 10-frame Braille (`⠋`…`⠏`) | `\| / - \` | Active work indicator |

## Motion tokens

All animation cadences are centralized in `crates/octocode-tui/src/theme/glyphs.rs`:

| Token | Duration | Purpose |
| --- | --- | --- |
| `SPINNER_INTERVAL` | 200 ms | Active spinner frame step |
| `SPINNER_DELAY` | 200 ms | Grace window before showing a spinner (avoids flicker on fast ops) |
| `FLASH` | 450 ms | Ease-out quadratic glow after an item finishes (`settle()`) |
| `GLOW_FRAME` | 200 ms | Step interval during the settle glow |
| `UNFOCUSED_DECOR` | 500 ms | Slowed cadence for decorative motion when the terminal loses focus |
| `BANNER_REVEAL` | 600 ms (64 ms step) | One-time startup wordmark reveal |

When reduced motion or screen-reader mode is active (`!motion_allowed(ctx)`), all motion returns `next_frame_in = None` and renders its static settled form immediately.
