# End-to-end terminal flows

All interactive terminal behavior flows between the Node host (`packages/coding-agent`), the Rust runtime (`octocode-core-loop` + `octocode-core-app` through `octocode-core-napi`), and the Rust terminal client (`octocode-tui`).

## 1. Startup and session boot

```mermaid
sequenceDiagram
  participant L as octocode-tui launcher
  participant H as Node Host (modes/rust-tui)
  participant C as octocode-tui client
  L->>H: spawn host with inherited Unix socket fd
  L->>C: attach TTY, adopt socket fd
  H->>C: host.meta (theme, keymap, settings, capabilities)
  H->>C: snapshot (initial session messages, tools, warnings)
  C->>C: build Theme + Banner + first frame
  C->>H: client.ready + viewport size
```

1. The launcher (`crates/octocode-tui/src/launcher.rs`) owns signal/hangup cleanup and spawns the Node host attached to a paired Unix domain socket.
2. `host.meta` delivers the resolved theme palette, keymap overrides, terminal capabilities, and settings (`tuiMode`, `screenReader`, `reducedMotion`, `emojiMarks`, `extras`).
3. `snapshot` hydrates `Store` in one step; the client paints the compact startup banner and prompt editor.

## 2. Prompt submission, queueing, and steering

```mermaid
flowchart TD
  Edit["User presses Submit / FollowUp"] --> Check{"Active run in progress?"}
  Check -->|No| Prompt["Send prompt RPC -> AgentSession -> octocode-core-loop"]
  Check -->|Yes, Submit| Steer["Queue as steering message (shown in Queue strip)"]
  Check -->|Yes, FollowUp| Follow["Queue as follow-up message (shown in Queue strip)"]
  Steer --> Drain["Loop drains steering at next turn boundary"]
  Follow --> Finish["Loop drains follow-up after current run settles"]
```

- Slash commands (`/model`, `/resume`, `/settings`, `/links`, `/warnings`, and related commands) route through `modes/rust-tui/submit.ts` and `slash-table.ts`; client-local pickers open immediately through `OverlayKind` while host-owned flows respond with `ui.request` or `response`.
- Pressing `Up` in an empty editor with queued messages opens `QueueListLayer`; `Alt+Up` (`app.message.dequeue`) pulls the last queued message back into the editor.

## 3. Streaming response and tool execution

```mermaid
sequenceDiagram
  participant AI as Provider Stream (Node)
  participant Loop as octocode-core-loop (Rust)
  participant App as octocode-core-app (Rust)
  participant Bridge as modes/rust-tui/bridge.ts
  participant TUI as octocode-tui (Rust)
  AI->>Loop: model.stream chunk (surrogate-sanitized)
  Loop->>App: DeltaLane::append (in-process inside N-API)
  App->>Bridge: ProjectionStep (FrameMeta + JSON, zero re-parse)
  Bridge->>TUI: DeltaWindow coalesced NDJSON frame
  TUI->>TUI: Store update -> LayoutCache -> diff paint
```

- **Strict FIFO ordering:** Both `ack: true` and `ack: false` runtime events serialize on `run.eventChain` in `runtime-agent/event-port.ts`; `model.stream` records a streaming delta only after `context.chunk` succeeds.
- **Zero-copy frame pass-through:** `message-render.ts` preserves exact frame object identity when no custom transform changes a message so `transport.ts` writes the pre-encoded Rust JSON string straight to the socket without re-encoding.
- **Inline commit transition:** While a cell is streaming or a tool is `Running`, it stays in the live viewport. Once it settles (and has no active animation), `ui::inline::take_commits` encodes it once and pushes it into terminal scrollback.

## 4. Interactive dialogs and pickers

```mermaid
flowchart LR
  Host["Host tool / command"] -->|ui.request (id, kind, payload)| Store["store.overlay"]
  Store --> Stack["LayerStack::sync -> modals::build"]
  Stack --> User["User navigates & confirms / cancels"]
  User -->|ui.response (id, answer / cancelled)| Host
```

- **Tool inspection behind prompts:** While an approval or choice dialog (`Ask`, `Approval`, `Confirm`, `Select`) is on top, `app.tools.expand` (`Ctrl+O`) still passes through to the transcript so the user can inspect tool output before deciding.
- **Non-blocking host errors:** Dismissing or cancelling any dialog sends an explicit cancellation response so pending host promises always settle cleanly.

## 5. Input routing and z-order

Every key event passes top-down through `crates/octocode-tui/src/ui/layers.rs`:

1. Repeat suppression for `app.clear` (`Ctrl+C`) and `app.interrupt` (`Esc`) so holding a key acts once.
2. `app.tools.expand` pass-through when a choice or approval dialog is active.
3. Top-to-bottom walk of open `LayerStack` overlays (a modal layer consumes unmatched keys so they never leak to the editor).
4. Autocomplete menu (`ui/popup/`).
5. Transcript search and selection (`ui/transcript/`).
6. Prompt editor (`ui/editor/`).
7. Global keymap (`KeyContext::Global`).

Pointer events route by hit-tested `Region` (`ui/interact.rs`) to the owning layer or base component; pointer-over highlight paints directly without scheduling an extra render pass unless the scrollbar highlight changed. Paste events go to the top layer, else to the editor.

## 6. Resize, replay, recovery, suspend, and shutdown

- **Resize / theme / session switch:** In inline mode, `InlineScreen::replay` clears the screen and scrollback (`CLEAR_ALL`), resets `InlineView`, and re-commits settled cells at the new width. In fullscreen mode, `LayoutCache` re-measures visible cells in place.
- **Output stall recovery:** When the terminal cannot keep up, `write_frame` drops intermediate live-only frames; once the output queue drains, `recover_rx` triggers a clean repaint in both inline and fullscreen modes.
- **Suspend (`Ctrl+Z`) and resume (`SIGCONT`):** Restores terminal modes cleanly on stop and forces a full repaint on resume.
- **Exit / hangup / host crash:** On exit, inline mode commits all remaining live rows and parks the cursor on a fresh line; terminal modes (raw mode, mouse capture, bracketed paste, kitty keyboard, alt screen) are always restored before printing any crash error.
