# Octocode terminal design system

Single reference for how the Octocode terminal interface looks, moves, handles input, and renders across terminals.

## Architecture and ownership

Octocode splits terminal ownership cleanly between data definitions in TypeScript and all rendering, layout, state, and interaction decisions in Rust (`crates/octocode-tui`).

```mermaid
flowchart LR
  TS["TypeScript Host<br/>themes, keymap overrides, tool data"] -->|NDJSON over Unix socket| IPC["octocode-tui IPC<br/>reader & writer threads"]
  IPC --> Store["Store<br/>transcript, status, overlay, keymap"]
  Store --> UI["UI & Design System<br/>ui/design.rs, theme/, cells/, modals/"]
  UI -->|Inline commits & live diff| Inline["InlineScreen<br/>DEC 2026 sync & scrollback"]
  UI -->|Fullscreen viewport| Alt["Ratatui Alt-Screen<br/>virtualized transcript"]
  Inline --> Out["Terminal Output Thread<br/>coalesced writes & backpressure"]
  Alt --> Out
```

| Concern                                               | Owner           | Source                                                    |
| ----------------------------------------------------- | --------------- | --------------------------------------------------------- |
| Theme palettes and user overrides                     | TypeScript data | `packages/coding-agent/src/theme/`                        |
| Token registry, OKLCH gradients, color degradation    | Rust            | `crates/octocode-tui/src/theme/`                          |
| Shared chrome, state lights, borders, selection style | Rust            | `crates/octocode-tui/src/ui/design.rs`                    |
| Layout bands, transcript cells, rich blocks, modals   | Rust            | `crates/octocode-tui/src/ui/`                             |
| Keymap resolution, layer z-order, pointer routing     | Rust            | `crates/octocode-tui/src/keymap.rs`, `src/ui/layers.rs`   |
| Accessibility rules and keyboard parity               | Rust            | `crates/octocode-tui/src/ui/accessibility.rs`             |
| Session projection and delta lane                     | Rust            | `crates/octocode-core-app/`, `crates/octocode-core-napi/` |

## Core design principles

1. **One owner per visual primitive.** Every surface reads state lights, tones, borders, separators, and selection highlight styles from `crates/octocode-tui/src/ui/design.rs` and `crates/octocode-tui/src/theme/glyphs.rs` instead of hardcoding glyphs or styles.
2. **Graceful degradation everywhere.** Every token degrades cleanly across `TrueColor`, `Ansi256`, `Ansi16`, and `NO_COLOR`; every Unicode mark has an exact ASCII stand-in when the locale is not UTF-8; every rich visual block has a plain-text projection for screen readers.
3. **Zero pointer-only actions.** Every clickable or scrollable region has a documented, bound keyboard route verified against the default keymap.
4. **Still when idle, calm while streaming.** Frame updates are driven strictly by events or explicit animation deadlines, never polling timers. Motion respects reduced-motion, screen-reader mode, and terminal focus loss.
5. **Untrusted host text stays sanitized.** Control sequences are stripped before rendering so host or tool output cannot corrupt terminal state.

## Pages in this folder

- [Tokens, Glyphs, and Motion](./TOKENS.md) — Semantic color tokens, four-tier color degradation, OKLCH gradients, state lights, Unicode/ASCII glyph sets, and animation timings.
- [Layout and Modes](./LAYOUT_AND_MODES.md) — Vertical screen anatomy, inline scrollback mode versus fullscreen alternate-screen mode, synchronized updates, and frame pacing.
- [Components and Overlays](./COMPONENTS.md) — Transcript cells, rich blocks, persistent chrome (banner, editor, working row, queue, footer), and the modal/picker/dialog catalog.
- [End-to-End Flows](./FLOWS.md) — Startup, prompt submission, streaming and tool execution, interactive dialogs, input routing, resize/replay, suspend, and shutdown.
- [Accessibility and Input](./ACCESSIBILITY_AND_INPUT.md) — Screen-reader behavior, `NO_COLOR`, reduced motion, exhaustive keyboard parity for pointer targets, and keymap contexts.
