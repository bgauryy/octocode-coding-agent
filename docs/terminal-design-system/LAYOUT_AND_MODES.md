# Layout and Modes

The terminal UI paints a single vertical stack of bands from top to bottom, with modal and floating layers composited over the base screen in z-order.

## Vertical screen anatomy

`crates/octocode-tui/src/ui.rs` divides the viewport bottom-up so persistent input chrome always stays anchored and readable while the transcript takes all remaining space:

```text
┌──────────────────────────────────────────────────────────┐
│  Banner (startup identity, backlog, status, warnings)    │  ← commits to scrollback in inline mode
│  Transcript (virtualized cells + optional scrollbar)     │  ← flexes to fill available height
│  Working row (active turn spinner, status, elapsed time) │  ← shown only while a run or tool is active
│  Above-editor widgets (cached wrapped feature rows)      │  ← bounded to 16 lines per widget
│  Queued messages strip (steering / follow-up preview)    │  ← shown only when messages are queued
│  Prompt editor (bordered input, cursor, slash/path menu) │  ← auto-grows within viewport cap
│  Below-editor widgets (cached wrapped feature rows)      │  ← bounded to 16 lines per widget
│  Footer (model, effort, permissions, context %, status)  │  ← 1–2 compact rows
└──────────────────────────────────────────────────────────┘
   Floating layers (top-most wins input):
   • Autocomplete popup (anchored above/below editor caret)
   • Pointer context menu & hover tooltip
   • Modal dialogs & pickers (centered or anchored framed blocks)
```

### Widget caching and caps

- Each feature widget (`AboveEditor` / `BelowEditor`) is capped at 16 visible lines (`MAX_WIDGET_LINES`), appending a muted `... (widget truncated)` line when clipped.
- Wrapped widget rows are cached by `(Widgets::rev(), width, theme_rev)` in `ViewState` so ANSI SGR parsing and line wrapping run only when widgets, terminal width, or theme actually change.

## Regular (inline) mode versus fullscreen mode

`octocode-tui` supports two rendering modes, toggled by the `tuiMode` setting (`fullscreen` default alternate screen, `regular` inline scrollback).

| Aspect                          | Regular mode (inline)                                                        | Fullscreen mode (default, alt-screen)                         |
| ------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Screen buffer                   | Primary terminal buffer                                                      | Alternate screen (`\x1b[?1049h`)                              |
| Scrollback                      | Native terminal scrollback                                                   | Internal virtualized viewport + optional scrollbar            |
| Settled cells                   | Drawn once and committed upward into scrollback (`ui/inline.rs`)             | Kept in transcript `LayoutCache`, drawn only when in viewport |
| Live region                     | Banner (until committed) + unsettled streaming/running cells + editor/footer | Full viewport                                                 |
| Resize / theme / session switch | Emits `CLEAR_ALL` replay and re-commits settled cells at new width           | Re-measures visible cells in place                            |
| Copy & scroll                   | Native terminal selection and scrollback work naturally                      | Mouse selection + `fullscreenCopyOnSelect` + wheel/key scroll |

### Inline rendering pipeline

1. **Per-cell streaming commits (`ui/inline.rs`):** Settled cells up to the first active/animated cell are encoded one cell at a time into a reused scratch `Buffer` using `draw_cell_plain` (never creating a monolithic multi-megabyte buffer and never registering stale hit-test regions for rows leaving the live viewport).
2. **Cached live index list:** `InlineView` caches visible uncommitted cell indices keyed by `store.transcript.structure()`, shared directly with `Transcript::render` so streaming frames skip committed history in O(1).
3. **Row-diff ANSI encoding (`terminal/inline.rs`, `app/inline.rs`):** Persistent `buf` / `prev_buf` buffers compare each live row cell-by-cell (`encode_rows_diff`), reusing the previously encoded ANSI string for unchanged rows.
4. **Synchronized update policy (DEC 2026):**
   - Normal commits (at most 32 rows and 8 KiB) stay inside a single `\x1b[?2026h ... \x1b[?2026l` block covering erase, commit lines, and live redraw so terminals never flash a blank screen.
   - Large replays and bulk bursts emit commits outside the sync block so terminal emulators never buffer hundreds of kilobytes inside one synchronized update; the scratch buffer shrinks back to 64 KiB afterward.

## Frame pacing and output backpressure

```mermaid
flowchart LR
  Events["Keys, Pointer, IPC Actions<br/>(max 128 actions/tick)"] --> Loop["app/run.rs select! loop"]
  Loop --> Driver["InlineFrameDriver<br/>(in-loop deadline pacing)"]
  Driver -->|Due & output not full| Draw["ui::draw + encode"]
  Draw -->|Essential commits / replays| OutE["write_essential"]
  Draw -->|Live-only frame updates| OutF["write_frame<br/>(frameQueueLimitBytes)"]
  OutE --> Writer["terminal/output.rs thread<br/>coalesced write_all + flush"]
  OutF --> Writer
  Writer -->|Queue drains| Recover["recover_rx wake"]
  Recover --> Loop
```

- **In-loop frame pacing (`app/frame.rs`, `app/run.rs`):** `InlineFrameDriver` runs directly inside the main `tokio::select!` loop with distinct budgets for typing (immediate), pointer motion (~60 fps), and streaming updates (~40 fps).
- **Bounded burst draining:** Synchronous host action draining caps at 128 actions per loop iteration so heavy event bursts cannot starve keystrokes or frame painting.
- **Output coalescing and drop-when-full:** `terminal/output.rs` batches consecutive queued byte chunks (up to 256 KiB per `write_all` + `flush`) while collapsing non-essential decoration updates (title, progress, clipboard) in place when the terminal stalls. Live-only frames drop under backpressure and repaint automatically once the output queue drains.
- **Off-loop IPC (`app/ipc.rs`):** Socket reading/JSON decoding (`tui-ipc-reader`, 32 MiB line cap) and JSON encoding/writing (`tui-ipc-writer`) run on dedicated OS threads so large snapshots never block UI responsiveness.
