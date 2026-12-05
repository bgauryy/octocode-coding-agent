# UI TODO: Rust terminal UI (`crates/octocode-tui`) and its bridge

Open items only, checked against the code by reading it (nothing was run). A `Remaining:` line says what is left of an item that is partly done. Finished items stay ticked in [TODO.md](TODO.md).

Scope: `crates/octocode-tui`, its host bridge `packages/coding-agent/src/modes/rust-tui/`, and the wire contract `packages/contracts/src/terminal-*.ts`. The wire reference is `crates/octocode-tui/WIRE.md`. The Rust UI is the default; `OCTOCODE_TUI=node` selects the Node UI.

## P0: behaviour

- [ ] **Retried attempts disappear from the transcript.**
  - Remaining: the client marks a live retry; the host still drops failed attempts from the transcript, so replay and resync do not show them.
  - After a retry the host resets the transcript without the failed attempt, so the client cannot show "Retried after error:".
  - Fix: keep failed attempts in the application transcript. This also changes what the web view shows, so it needs an owner decision.
- [ ] **Flaky test:** `ui::transcript::tests::the_scrollbar_setting_hides_it_or_keeps_it_on_screen` failed once in about seven full runs (`next_frame` was `Some(0ns)`). Cause not found.
- [ ] **Not reproduced: the host closed the connection at startup.** Once, with the client started through a logging proxy (`OCTOCODE_RUST_TUI_BIN` naming a Node script that relays fd 3), the client printed `Disconnected from Octocode: the host closed the connection`, the host exited, and no Node UI took over (the pane was left in cooked mode). Three later starts through the same proxy worked, so the proxy may be the cause.
- [ ] **Ordered frames wait behind a slow `submit`.** A typed line or queue edit waits for an earlier `submit` that is awaiting a dialog or a session switch. Esc, `ui.response`, `ui.hold` and read-only frames do not wait. Decide whether that is acceptable.

## P1: visual differences from the Node UI (found by running both)

- [ ] Dialogs and pickers float as a centred box over the transcript; Node puts them in the editor's place.
- [ ] With Octocode's editor feature, Node draws the working line on its own row with `esc interrupt` and a shimmer (as `docs/tui.md` documents); Rust puts it in the editor border and drops the hint. Cause on the Node side: the default editor sets `embedWorkingStatus: true` (`interactive-mode/create-host.ts:187`), but the feature's replacement is `new CustomEditor(tui, theme, keybindings)` without it (`octocode/ui/editor.ts:219`). Decide which placement is intended; the RFC's STA-6 exclusion assumes the border.
- [ ] The editor has no blank row above it once the transcript is full, and the banner has none above it.
- [ ] Startup warnings and the startup strip are never shown, so warnings filed by the listing (skills, tmux keys, feature problems) never reach a Rust user. `docs/tui.md`'s "not drawn" table does not list it, and the RFC's BNR-14 exclusion says it shows the not-available notice, which it does not.
  - Remaining: startup diagnostics, the model-fallback message and keybinding notices now arrive; the startup strip and listing warnings do not.
- [ ] The ask card collapses to `… +2 lines`; Node's own renderer always lists the answers. The display contract has no way to say "show this block collapsed". In the ask dialog, the first question's hint leaves out `shift+tab/left/tab/right questions`, and the working line drops Node's `2 questions:` prefix.
- [ ] Palette-index themes (`octocode-ansi`, and the system theme when the terminal does not answer OSC 11) reach the client as fixed `#rrggbb` (`rust-tui/theme.ts`), so they do not follow the user's palette, and Rust blends them in gradients where TS's `canBlendColors` refuses. From code reading; not checked live.
- [ ] Motion: no decoration hold while scrolling (ANM-15); no 240 ms fade into the `!` border (ANM-17); running tool lights step every 200 ms with a 450 ms done flash, where Node repaints tool rows on the 1 s tick (TS to decide which is intended).
- [ ] ASCII locale: page legends are built from the ASCII glyph set (`modals/page.rs`) while the host's row badges stay Unicode.
- [ ] Startup notices come in a different order (Rust: MCP failure, then GitHub; Node: GitHub first).
- [ ] 56 lower-priority parity rows are partial or missing (`inventory/_parity-status.md`). Not drawn by the client at all: sign-in, provider and model pages, the agents panel, LaTeX and Mermaid layout, feature-defined components, Windows (the host starts the Node UI).

## P1: one owner per fact

- [ ] **Settings and identity ride in two frames.** `host.meta.settings` and `host.settings`; `sessionName`, `permissionMode`, `cwd`, `home` in both `host.meta` and `host.footer.state`. Fix: one frame per fact.
  - Remaining: `host.settings` is gone; `cwd`, `home` and `sessionName` are still in both `host.meta` and the footer state.
- [ ] **The event loop writes store fields directly** (`app.rs`: `terminal_colors`, `appearance`, `quit`, `now`). Fix: `Action::TerminalColors`, `Action::TerminalGone`, `Action::Signal(code)`.
  - Remaining: `store.now` is still written directly in `app.rs`.
- [ ] **Slash handlers are copied from the Node UI.** `slash-host.ts`, `slash-reports.ts`, `slash-table.ts` and parts of `submit.ts`, `queue.ts`, `pick-session.ts` repeat `interactive-mode/` code (rename, new, clone, compact, export, reload, quit, `/diff`, `/btw`, `/help`, the startup hold, the held queue) and reach Node functions through five `as unknown as` casts (`commands.ts:42`, `slash-host.ts:69`, `slash-reports.ts:48`, `surfaces.ts:91,126`). Fix: a host-neutral module with a typed `showStatus / showWarning / confirm` port that both UIs call.
- [ ] **Bridge lifecycle flags are spread** over the `index.ts` closure, `Bridge` and the transport; `pending` is mutated from five places.
  - Remaining: `closed` is still tracked separately in `index.ts`, `bridge.ts` and `transport.ts`.
- [ ] **Presentation tables copied by hand from TS:** the permission chip's tone, short label and icon are re-derived from the mode string (`footer/parts.rs` vs `octocode/permission/mode.ts`), and motion constants are copied (`theme/glyphs.rs`, `ui/banner.rs`). Tests check literal values, not TS-generated fixtures.

## P1: contract

- [ ] **Outgoing host frames skip the schemas.** `session-ui.ts`, `footer.ts` and `requests.ts` cast to the frame types; `parseTerminalHostFrame` runs only in tests. Fix: type `uiRequest` by method and validate in dev and test.
- [ ] **Move the Rust wire mirror** (`crates/octocode-tui/src/protocol/`) into `octocode-core-contracts`, as `AGENTS.md` describes.

## P2: structure

- [ ] **Two list engines.** `modals/picker.rs` re-implements most of `modals/list_kit.rs` (search line, vim keys, windowing, position label, `fit_hints`, `hint_line`); `queue.rs` and `modals/page.rs` have third and fourth copies of the ranked-hint type. Fix: `list_kit` owns hints, keys, search and window; the picker keeps multi-line rows and headings.
  - Remaining: the picker shares the hint and position helpers with `list_kit` but keeps its own search line, windowing and vim keys.
- [ ] **Text editing outside the keymap.** The queue's `TextEdit` (`ui/queue.rs`) and the search box (`ui/transcript/search.rs`) edit with raw keys and have no undo, kill ring or word motion. Fix: `TextArea` and `LineInput`. This changes which keys work there.
- [ ] **Raw-key fallbacks.** The queue list still accepts Esc, `q`, arrows and paging keys after resolving `tui.select.*`, so unbinding a key does not disable it; the `j` / `k` handling is repeated in five files.
  - Remaining: Esc, arrows and paging now honour unbinding; `q`, `j` and `k` do not.
- [ ] **Files over 2,000 lines with a clear seam:** `ui/transcript.rs` (paint, input), `ui/cells/tool.rs` (header, result, display blocks), `ui/popup.rs` (detect, catalog, draw), `ui/modals/session.rs` (query), `ui/modals/ask.rs` (the shared dialog frame belongs with `list_kit`), `ui/modals/dialogs.rs`, `ui/pointer.rs` (context menu). Also `store/wire.rs` (dispatch, snapshot, events, `ui.request`, responses) and `app.rs`.
  - Remaining (still over 2,000 lines): `ui/transcript.rs`, `ui/cells/tool.rs`, `ui/popup.rs`, `modals/session.rs`, `modals/ask.rs`, `modals/dialogs.rs`.
- [ ] **Unreachable code kept on purpose, decide:** `#[cfg(not(unix))]` branches (the reader refuses to start off Unix), `KeyPlatform::Windows`, `LineInput` secret and placeholder (settable only in tests), the redo stack (no redo command), keymap conflict detection (only tests read it), `--demo` fixture JSON in the release binary, two different `water_fill` algorithms under one name.

## P2: performance (not measured; measure before changing)

- [ ] `ui/transcript.rs` rebuilds the height list and prefix sums for every cell on every draw, including spinner ticks. Candidate: a persistent height index invalidated per cell. Measure with a 5,000-cell session.
- [ ] An active search walks every cell each frame.
- [ ] The session picker re-parses the query, sorts and rebuilds the fork tree on every draw and up to three times per key (`modals/session.rs` `rows()`); picker sources hash their whole input every draw, and four sources have no stamp at all.
- [ ] `desired_height` and `render` each build the full layout in `ui/editor.rs`, `modals/ask.rs`, `modals/trust.rs`, `ui/queue.rs`.
- [ ] Blocking calls on the event-loop thread: clipboard copy (`tmux load-buffer` polls up to 2 s), `files::walk_scope` (up to 1.5 s), image paste encoding in a key handler (the temp file is never removed), `Reader::pause` (up to 500 ms). Candidate: a clipboard thread; walks and clipboard reads as effects.
- [ ] `Kind::Essential` terminal writes go to an unbounded channel; a terminal that stops reading accumulates titles, progress and OSC 52 payloads.
  - Remaining: titles, progress and OSC 52 are now latest-only; only small mode and restore writes use the unbounded channel. Close if that is enough.

## Owner decisions

- [ ] Whether to change "Never make Rust required" and remove the Node UI (`packages/tui`, `modes/interactive`). Blocked today by startup prompts, sign-in pages and Windows.
  - Remaining: Rust is required (`AGENTS.md`) and the Rust UI is the default; the Node UI is still there (`OCTOCODE_TUI=node` and the fallback).
- [ ] Whether to keep the client's own stdin reader and key decoder (`terminal/input/`) instead of crossterm's. It fixed orphaned processes spinning at 100% CPU; an ESC inside a CSI sequence decodes differently from the TypeScript parser on purpose.
- [ ] Whether thinking timings should survive a fork or resume. They now clear on a session rebind; removing one `thinking_spans.clear()` in `TranscriptSlice::clear_locals` restores the old behaviour.
- [ ] Whether an evicted long assistant block may show its preview until toggled, or should refetch on scroll.
- [ ] Banner identity refresh on a model switch; memory growth of `cells` in very long sessions; images under tmux and screen.

## Repo check

- [ ] `yarn run check` failed 6 of 15 (typecheck, lint, format, workspace, boundaries, unused) on files other sessions are editing: `packages/acp/src/**`, `octocode/subagents/pool/**`, `octocode/team/**`, `core/rust-core/client.ts`, and a stale workspace state bundle (`yarn run generate:workspace`). Rerun once those land; the terminal UI files were clean in a filtered typecheck.

## Host (both UIs)

- [ ] The Node UI shows that failure twice at startup: in the `⚠ N warnings` summary and again as its own notice.

# Leftovers outside the terminal UI

## In progress when the session closed (may not compile)

- [ ] **One stagger gate and no second provider stack: half-done.** A pair deleted `crates/octocode-core-ai/src/stream.rs` and `transport.rs` and edited `stagger.rs`, `lib.rs`, `Cargo.toml`, `crates/octocode-core-loop/src/pool.rs`, `crates/octocode-core-contracts/src/rpc.rs`, `subagents/pool/rust-pool.ts`, `subagents/pool/run-limits.ts` and `subagents/stagger.ts`. Its tests and review did not run.
  - First: `cargo check --workspace --all-targets`, then `cargo test -p octocode-core-ai -p octocode-core-loop -p octocode-core-contracts`, `yarn build:rust`, and the pool, stagger and cache-matrix tests in `packages/coding-agent`.
  - Finish or revert. Another session changed gate fixtures, `gate.rs` and `policy/context.rs` in the same folders, so revert file by file after reading `git diff HEAD`.
  - Goal: a pooled child waits at one gate (today `rust-pool.ts` awaits `run.ready`, then the Rust runtime takes its own gate on turn 1); the `endpoint.api` and `url` fields go if nothing reads them.

## Core: Rust decides, TypeScript defines

- [ ] **Model-visible text still in Rust.** `FALLBACK_TRUNCATED` (`host_turns/tool_batch.rs`), `BLOCKED_TEXT` and `ABORTED_TEXT` (`host_turns/tool_call.rs`), and the summary header in `octocode-core-session/src/transcript.rs` (`build_branch_messages`, called only by tests). Make every run start send `texts`, make it required in the contract, delete the literals.
- [ ] **Pool frames are not a contract.** They are hand-written in `subagents/pool/rust-pool-types.ts` with no fixtures. Move them to `packages/contracts`, mirror in `octocode-core-contracts`, add fixtures TypeScript writes and Rust reads.
- [ ] **Report status words are duplicated.** `parse_leading_outcome` (`crates/octocode-core-loop/src/session_loop.rs`) copies `REPORT_STATUSES` (`native/prompts/report.ts`). TypeScript should parse, or pass the words in the start request.
- [ ] **Permission decisions still in TypeScript:** credentials (`permission/credential-store.ts`), MCP and browser classification, shell reservations, the final ask-or-not for shell modes. Another session was editing the credential and MCP gate fixtures; check its state first.
- [ ] **The permission known-differences list is gone** from `crates/octocode-core-policy/fixtures/decisions/`. Confirm the corpus replay still fails on a TypeScript and Rust disagreement, and that the list was not dropped with differences left.
- [ ] **Native tools:** only bash, file and read/search are in Rust. Decide per tool which of the rest are services that stay in TypeScript.
- [ ] **Process children remain** for browser, desktop and message-taking team children (`subagents/process/`, 17 files). Serve them from the runtime, then delete.
- [ ] **Node terminal UI remains** (`modes/interactive`, `packages/tui`) as the `OCTOCODE_TUI=node` choice and the fallback.

## Verification

- [ ] One full `yarn run check` and one full `yarn test` on the combined tree; neither has run since several sessions' work was merged. Rebuild `packages/common` and the addon first.
- [ ] Unattributed failures from earlier runs: five `harness-audit` tests, the flaky `db` lock-deadline test, `provider-settings-watch` (fails about one run in three alone), the `wake/ticket-results.ts` to `team/store/workspace.ts` boundary.
- [ ] The scripted model server from an earlier session (`harness.mjs`) may still be running; stop it if so.
- [ ] Commit: everything since `e0165c85d` is uncommitted, including this file and the `TODO.md` ticks.

## Decisions needed from the owner

- [ ] Credentials: TypeScript adopts the wider list, or Rust is narrowed.
- [ ] Who builds and ships the Rust artifacts (the addon and the terminal UI binary), and whether Windows is supported.
- [ ] Whether the feature API stays TypeScript.
- [ ] Whether to drop "a peer cannot stop a running child" from `docs/subagents.md`.

## Still listed in TODO.md

- Online `yarn build` (runs `generate:models`) has not been run; only `build:offline`.
- Open questions and task state of the two RFCs under `.octocode/octocode-rfc-generator/` have not been updated with the latest work.
