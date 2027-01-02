---
status: Implemented
confidence: High for state, motion and event handling, each traced to source and covered by a test; medium for flicker and emoji width in real terminals, which no test here can show
question: Does every event reach the screen once, truthfully and in one visual language?
next: Look at a live session in VS Code and one other terminal (Q1)
---

# RFC: Terminal UI refinement

The terminal UI already has a design system, and the code follows it. The faults were at its edges: a few events were lost or drawn wrongly, three marks and colours had no clear rule, and the design pages had drifted from the code. This RFC keeps the system, fixes those faults, settles the three rules, and records what every event and tool draws.

## Summary

| Area                    | Decision                                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Truthful states         | A group shows its worst call, a failed card keeps its text, and a command that fails without a message still says so (F1) |
| Session switch          | The new session is named before its features speak, so its footer, status and notices stay (F2)                           |
| Panels and clocks       | A panel learns its size from its first draw; a waiting agent's clock keeps counting (F3)                                  |
| Motion                  | `NO_COLOR` removes colour, not motion. A frame is requested only when it can look different (F4)                          |
| Spinners                | Five families, each with one meaning; the sparkle is gone and agent rows use the orbit (F5)                               |
| Shell mode              | The `!` border uses the text ink, stronger than the normal border and never a state colour (F6)                           |
| Small and plain screens | Charts, gauges and canvases have ASCII and small-size forms; long shortcut rows wrap (F7)                                 |
| Keys                    | The editor border names `esc interrupt` during a run, and Esc reaches the run with text selected (F8)                     |
| Design pages            | The token page is checked against the code by a test (F9)                                                                 |

## Problem and context

The interactive UI is one Rust client, [`crates/octocode-tui`](../crates/octocode-tui). The TypeScript host sends it frames; a store applies them; components draw the store. A fault in any step shows up as a screen that says something untrue:

- A finished `Read & Search` group drew a green `✓` whatever its calls had returned.
- After `/new`, `/resume` or `/fork` the client cleared the footer and notices twice. The second time removed what the new session had just sent.
- A panel opened in an idle session drew once and never told its feature how large it was.
- One malformed extension frame left a fault behind, which redrew an idle screen at every host beat.
- Under `NO_COLOR` tool cards froze while the working line kept moving.

## Goals and scope

- Every host frame and session event has a known place on screen, or a stated reason to have none.
- A mark, colour or movement means the same thing on every surface.
- An idle screen asks for no frames.

Out of scope: fonts, which the terminal owns; the web pages' own design; new themes.

## Features

| ID  | Consumer                          | Before → after                                                                                                                                                                                      | Accepted by |
| --- | --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- |
| F1  | User                              | A group with a failed call: `✓ Read & Search · 3 calls` → `✗ Read & Search · 3 calls · 1 failed`                                                                                                    | V1          |
| F2  | User                              | After `/new`: missing permission mode, branch and startup notices → all shown                                                                                                                       | V2          |
| F3  | User, feature author              | `panel.size` sent at some later frame → sent after the first draw and after each resize. A waiting agent's clock stands still → counts                                                              | V3          |
| F4  | User                              | `NO_COLOR`: still tool cards beside moving lines → everything moves. Without colour blends, a finished call or the startup shimmer asks for no redraw, and neither does an event that draws nothing | V4          |
| F5  | User                              | Six spinner families, two with unclear use → five with one meaning each                                                                                                                             | V5          |
| F6  | User                              | Typing `!` dims the border → the border takes the text ink; `!!`, which stays out of context, remains dim in the transcript                                                                         | V6          |
| F7  | User on a small or ASCII terminal | Broken block characters, cramped pictures, cut shortcuts → ASCII marks, the block's text, wrapped rows                                                                                              | V7          |
| F8  | User                              | No visible way to stop a run; Esc only cleared a selection → the border names the key and one Esc does both                                                                                         | V8          |
| F9  | Contributor                       | Design pages listing old marks and timings → a test fails when they differ from the code                                                                                                            | V9          |

## Proposed design

### From event to screen

```mermaid
flowchart LR
  H["Host: bridge.ts, stream.ts"] --> D["Decode: protocol/"]
  D --> S["Store: store/wire.rs"]
  S --> F["Frame schedule: app/client.rs"]
  F --> C["Components: ui/"]
  C --> T["Terminal"]
```

The store is the only owner of state. Components read it and never change it. Changes that arrive together share one frame: 25 ms apart while output streams, 250 ms without focus. Spinners and lights step together every 120 ms.

### Host frames

| Frame                                | Drawn as                                                                                                            |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `snapshot`                           | The whole transcript, working line and footer                                                                       |
| `event`                              | See the next table                                                                                                  |
| `resumed`                            | Nothing, or a new snapshot when positions differ                                                                    |
| `resync`                             | Nothing until the snapshot that follows                                                                             |
| `host.meta`                          | Theme, key bindings, startup banner; a new session id clears the old session's footer, widgets, dialogs and notices |
| `host.footer`                        | Footer rows; the checklist above the editor                                                                         |
| `host.commands`                      | The `/` completion list and the command window                                                                      |
| `host.queue`                         | Queued messages above the editor                                                                                    |
| `host.widgets`                       | The agent list and delivery line beside the editor                                                                  |
| `host.nextSteps`                     | Numbered suggestions above an empty, idle editor                                                                    |
| `host.tick`                          | Nothing: it only proves the host is alive                                                                           |
| `ui.request`                         | A dialog, a notice, a status or widget, editor text, or the terminal title, by its method                           |
| `ui.dismiss`                         | Closes its dialog                                                                                                   |
| `response`                           | The result of a key or command: a list, a notice, restored text, or nothing                                         |
| `notify`                             | A desktop notification from the terminal; the screen does not change                                                |
| `report`                             | A report card in the transcript                                                                                     |
| `panel.*`, `editor.*`, `input.watch` | A feature's panel, ghost text, completions, or a key listener with nothing drawn                                    |
| Unknown or malformed                 | Unknown: a debug record. Malformed: one notice per kind and a fresh snapshot, cleared when the kind decodes again   |

### Session events

| Event                                                   | Drawn as                                                                                       |
| ------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `run.started`                                           | Working line in the editor's top border: words at once, spinner after 200 ms, clock after 1 s  |
| `run.settled`                                           | The working line goes; a failed or stopped run leaves a transcript row                         |
| `message.started`, `message.delta`, `message.completed` | A user, assistant, shell or summary cell; only the changed cell is laid out again              |
| `tool.started`, `tool.progress`                         | A tool card or a `Read & Search` group with a moving light, clock and live tail                |
| `tool.completed`                                        | The card settles to `●` or `✗` with its duration and result; a group settles to its worst call |
| `session.activity`                                      | A notice, live shell output or an activity row, by kind                                        |
| `session.status`                                        | Working line: compaction, retry countdown or offline wait                                      |
| `session.phase`                                         | Working line: waiting, resuming, scheduled, or how the work ended                              |
| `session.awaiting`                                      | Footer light and `Waiting for your answer`                                                     |
| `session.model`, `session.models`                       | Model and thinking windows; the footer until the host's own arrives                            |
| `session.usage`                                         | Footer cost and context, until the host's own footer arrives                                   |
| `session.quota`, `queue.changed`                        | Nothing: `host.footer` and `host.queue` carry what is shown                                    |
| `session.reset`                                         | The transcript is rebuilt; local notices stay                                                  |
| `command.receipt`                                       | Nothing on success; an error notice on failure                                                 |
| `application.error`                                     | An error row in the transcript                                                                 |

### Tools and their results

Every tool shares one header: light, title, summary, facts and time. The kind changes only what a folded card shows.

| Kind or block                        | Folded                                                                   | Open                                                             |
| ------------------------------------ | ------------------------------------------------------------------------ | ---------------------------------------------------------------- |
| `read`, `search`, `fetch`            | Two or more in a row become one group; alone, the header and its outcome | The result                                                       |
| `edit`                               | Lines added and removed, one row per file                                | The diff                                                         |
| `execute`                            | Outcome, last output lines and notes                                     | Full output                                                      |
| Other kinds                          | Header and outcome; a failure shows its first lines                      | All blocks                                                       |
| Text, code, diff, table, tree, image | One summary or the first lines                                           | The block, wrapped or scrolled                                   |
| Chart, bars, gauge, canvas           | Their text                                                               | The picture; its text below 12 × 4 cells for charts and canvases |

### States, motion and colour

| State   | Light | Result | ASCII | Colour    | Motion                 |
| ------- | ----- | ------ | ----- | --------- | ---------------------- |
| Pending | `○`   | `○`    | `o`   | `dim`     | None                   |
| Running | `◐`   | `◐`    | `*`   | `running` | Phase circle           |
| Waiting | `◇`   | `◇`    | `?`   | `warning` | None; its clock counts |
| Done    | `●`   | `✓`    | `+`   | `success` | Settles once           |
| Failed  | `✗`   | `✗`    | `x`   | `error`   | Flares once            |
| Stopped | `⊘`   | `⊘`    | `#`   | `muted`   | None                   |

| Spinner      | Meaning                                        |
| ------------ | ---------------------------------------------- |
| Braille      | The model thinks or writes; something loads    |
| Orbit        | Tools run, agents run, or the session waits    |
| Phase circle | One tool call is running                       |
| Pulse        | A retry is counting down                       |
| Snake        | Context is compacted or saved output is loaded |

## Decisions and reasoning

**D1: `NO_COLOR` keeps motion.** Evidence: the [configuration page](../packages/coding-agent/docs/configuration.md) already says so, and every surface but tool cards moved. Reasoning: people who want stillness have the reduced-motion setting, and one setting per need is easier to predict. Rejected: holding everything still, which would leave a long run without colour looking stuck. `TERM=dumb` also removes colour; the client moves the cursor to draw at all, so still marks would not make it safe there. Reverses if: a supported terminal without colour cannot redraw in place.

**D2: five spinner families.** Evidence: the sparkle was hidden whenever the reply itself was visible, which is the usual case. Reasoning: a mark people rarely see teaches nothing, and agent rows should match the orbit already used for running agents in the checklist. Rejected: keeping all six and correcting only comments, which leaves two marks for one meaning. Reverses if: a surface needs to tell writing from thinking while the reply is off screen.

**D3: shell mode uses the text ink.** Evidence: in most themes `bashMode` was `dim`, the same value as the border it replaces, and a theme test forbids state colours for it. Reasoning: contrast tells the mode apart without borrowing a meaning, and it holds in the colour-blind and 16-colour themes. Rejected: the accent, which marks selection and thinking levels; yellow or green, which mark states; `muted`, too close to the border. Reverses if: users miss the mode despite the stronger border and the `! shell` label.

**D4: name a new session first.** Evidence: the client clears the old session when it hears a new id, and the host sent that id after the new session's features had spoken. Reasoning: one ordered hand-over needs no special cases. Rejected: keeping frames back until the snapshot, which adds a queue to maintain. Reverses if: a feature must draw before its session has an id.

**D5: `muted` and `dim` stay equal in the 16-colour theme.** Evidence: the palette's only darker grey is too faint for text on a dark grey background, and a theme test keeps this theme inside the terminal's own palette, with error red as the one exception. Reasoning: position and wording already separate the two, and a theme that follows the user's palette should not fix a colour for a small gain. Rejected: the darker grey, which fails contrast; a fixed grey from the 256-colour palette, which ignores the user's palette. Reverses if: users of this theme cannot tell hints from details.

## Risks and mitigations

| Risk                                     | Mitigation                                                                       |
| ---------------------------------------- | -------------------------------------------------------------------------------- |
| More frames under `NO_COLOR`             | Marks share the 120 ms step, slow down without focus, and stop when the run ends |
| A custom theme that sets `bashMode`      | It keeps its own value; only the built-in and terminal-derived themes change     |
| A rebinding host sends `host.meta` twice | The first uses the theme already shown; the second carries the final facts       |

## Tasks and rollout

| ID  | Task                                                                                          | Where                                                                                                                                                                                             | Serves | Depends on | Done when |
| --- | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ---------- | --------- |
| T1  | Worst-call state and counts for groups; text for failed cards; a fallback for silent failures | [`batch.rs`](../crates/octocode-tui/src/ui/cells/batch.rs), [`tool.rs`](../crates/octocode-tui/src/ui/cells/tool.rs), [`events.rs`](../crates/octocode-tui/src/store/wire/events.rs)              | F1     | None       | V1 passes |
| T2  | Name the session before binding its features, clear the old one once, resend the footer       | [`bridge.ts`](../packages/coding-agent/src/modes/rust-tui/bridge.ts), [`wire.rs`](../crates/octocode-tui/src/store/wire.rs), [`snapshot.rs`](../crates/octocode-tui/src/store/wire/snapshot.rs)   | F2     | None       | V2 passes |
| T3  | Measure layers after drawing; keep waiting clocks; end extension faults                       | [`client.rs`](../crates/octocode-tui/src/app/client.rs), [`status.rs`](../crates/octocode-tui/src/ui/widgets/status.rs), [`wire.rs`](../crates/octocode-tui/src/store/wire.rs)                    | F3     | None       | V3 passes |
| T4  | One motion rule; no frames for invisible blends or undrawn events                             | [`tool.rs`](../crates/octocode-tui/src/ui/cells/tool.rs), [`effects.rs`](../crates/octocode-tui/src/theme/effects.rs), [`banner.rs`](../crates/octocode-tui/src/ui/banner.rs)                     | F4     | None       | V4 passes |
| T5  | Remove the sparkle; orbit for agent rows                                                      | [`glyphs.rs`](../crates/octocode-tui/src/theme/glyphs.rs), [`motion.rs`](../crates/octocode-tui/src/ui/working/motion.rs), [`agents_row.rs`](../crates/octocode-tui/src/ui/widgets/agents_row.rs) | F5     | T4         | V5 passes |
| T6  | Text ink for `bashMode` in every theme                                                        | [`theme/`](../packages/coding-agent/src/theme)                                                                                                                                                    | F6     | None       | V6 passes |
| T7  | ASCII and small-size forms; wrapped shortcut rows                                             | [`rich/`](../crates/octocode-tui/src/ui/rich), [`hotkeys.rs`](../crates/octocode-tui/src/ui/modals/hotkeys.rs)                                                                                    | F7     | None       | V7 passes |
| T8  | Interrupt hint and Esc with a selection                                                       | [`editor.rs`](../crates/octocode-tui/src/ui/editor.rs), [`input.rs`](../crates/octocode-tui/src/ui/transcript/input.rs)                                                                           | F8     | None       | V8 passes |
| T9  | Correct the design pages and check them                                                       | [`TOKENS.md`](terminal-design-system/TOKENS.md), [`design_lint.rs`](../crates/octocode-tui/src/ui/tests/design_lint.rs)                                                                           | F9     | T5, T6     | V9 passes |

The host and client ship together, so there is no mixed-version period. To roll back, revert the change: no stored data or setting changes shape.

## Validation and success

Run `cargo test -p octocode-tui` for the client, and the theme and `rust-tui` tests in `packages/coding-agent` for the host.

| ID  | Feature | Check                                                                                                                                                                                                       |
| --- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| V1  | F1      | Given a group with a failed call, when it settles, then it shows `✗` and the count. Given a receipt that failed without a message, then one error notice appears                                            |
| V2  | F2      | Given a session with a footer and notices, when another session is named and sends its own, then only the new ones remain after its snapshot                                                                |
| V3  | F3      | Given an idle client, when a panel opens or the window resizes, then one draw sends one size. Given only waiting agents, then the next frame is the clock's next second                                     |
| V4  | F4      | Given `NO_COLOR`, when a call runs, then it steps as it does in colour. Given no blends, when a call finishes, then no frame is requested. Given a quota event or a successful receipt, then none is either |
| V5  | F5      | Given a running agent, then its mark is an orbit frame, slower while the session only waits, and every spinner has an ASCII form                                                                            |
| V6  | F6      | Given each built-in theme, then `bashMode` reaches 4.5:1 contrast and shares no hue with a state colour                                                                                                     |
| V7  | F7      | Given an ASCII terminal or a very small area, when a chart or canvas is drawn, then it shows ASCII or its text                                                                                              |
| V8  | F8      | Given a run and a selection, when Esc is pressed, then the selection clears and the run is asked to stop                                                                                                    |
| V9  | F9      | Given a changed mark or timing, when the design page is not updated, then the test fails                                                                                                                    |

## Open questions

- Non-blocking (Q1): the demo in tmux keeps its borders aligned with joined emoji, flags and wide characters, follows the documented Esc, Ctrl+C and `!` behaviour, redraws cleanly after a resize, writes nothing while idle and never clears the full screen during a reply. Flicker and each terminal's own emoji widths have not been watched in VS Code or Ghostty. Settled by a session in both; owner: maintainer.

## Sources

- Design pages: [tokens](terminal-design-system/TOKENS.md), [components](terminal-design-system/COMPONENTS.md), [accessibility and input](terminal-design-system/ACCESSIBILITY_AND_INPUT.md)
- User pages: [terminal design](../packages/coding-agent/docs/tui-design.md), [configuration](../packages/coding-agent/docs/configuration.md)
- Earlier RFC: [startup screen and brand](RFC_STARTUP_AND_BRAND.md)
- Event contracts: [`host.rs`](../crates/octocode-tui/src/protocol/host.rs), [`application.rs`](../crates/octocode-tui/src/protocol/application.rs)
- Host: [`bridge.ts`](../packages/coding-agent/src/modes/rust-tui/bridge.ts), [`stream.ts`](../packages/coding-agent/src/modes/rust-tui/stream.ts)
- Client: [`octocode-tui`](../crates/octocode-tui), [`wire.rs`](../crates/octocode-tui/src/store/wire.rs), [`snapshot.rs`](../crates/octocode-tui/src/store/wire/snapshot.rs), [`events.rs`](../crates/octocode-tui/src/store/wire/events.rs), [`client.rs`](../crates/octocode-tui/src/app/client.rs)
- Marks and motion: [`glyphs.rs`](../crates/octocode-tui/src/theme/glyphs.rs), [`effects.rs`](../crates/octocode-tui/src/theme/effects.rs), [`motion.rs`](../crates/octocode-tui/src/ui/working/motion.rs), [`banner.rs`](../crates/octocode-tui/src/ui/banner.rs), [`agents_row.rs`](../crates/octocode-tui/src/ui/widgets/agents_row.rs), [`status.rs`](../crates/octocode-tui/src/ui/widgets/status.rs)
- Cells, blocks and input: [`tool.rs`](../crates/octocode-tui/src/ui/cells/tool.rs), [`batch.rs`](../crates/octocode-tui/src/ui/cells/batch.rs), [`rich/`](../crates/octocode-tui/src/ui/rich), [`hotkeys.rs`](../crates/octocode-tui/src/ui/modals/hotkeys.rs), [`editor.rs`](../crates/octocode-tui/src/ui/editor.rs), [`input.rs`](../crates/octocode-tui/src/ui/transcript/input.rs)
- Themes and tests: [`theme/`](../packages/coding-agent/src/theme), [theme contrast test](../packages/coding-agent/test/theme-contrast.test.ts), [`design_lint.rs`](../crates/octocode-tui/src/ui/tests/design_lint.rs)
