# WIRE: Rust TUI ↔ TypeScript bridge frames

The NDJSON protocol between `crates/octocode-tui` (the client) and the TypeScript bridge in `packages/coding-agent/src/modes/rust-tui/` (the host). The client owns the terminal and sends intents; the host owns the session, settings and policy.

| What                       | Where                                                                                                                                             |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contract (TypeBox schemas) | `packages/contracts/src/terminal-client.ts` and the `terminal-{shared,host,ui-request,client-frames,responses,activity}.ts` modules it re-exports |
| Rust mirror                | `crates/octocode-tui/src/protocol/{host,client,application,display}.rs`                                                                           |
| Host                       | `packages/coding-agent/src/modes/rust-tui/`                                                                                                       |
| Shared fixtures            | `crates/octocode-tui/fixtures/wire/` (§6.1)                                                                                                       |

The schemas are the source of truth: change them first, then the Rust mirror, then the fixtures.

Every field name below is the wire spelling. `?` marks an optional field: omit it rather than sending `null`, unless the row says `null` is meaningful. Two notes recur in the tables: **defined; not sent by the host** and **defined; not sent by the client** mark something the schema and the other side's decoder accept that nothing emits.

- Bridge protocol version: **2** (`TERMINAL_BRIDGE_PROTOCOL_VERSION`, Rust `BRIDGE_PROTOCOL_VERSION`), carried in `hello.protocol` and `host.meta.protocol`.
- Application protocol version: `APPLICATION_PROTOCOL_VERSION` = 1 (`packages/contracts/src/application.ts`), for the forwarded application frames.

## 1. Transport

**Pressure.** Both directions are bounded. The host pulls input only while its decoded frame queue has room, leaving excess bytes in the socket. Work dispatched from that queue has separate count and text limits; stop commands and dialog replies have reserved capacity so they can release ordinary requests that are waiting. A request refused before starting gets its own `response{ok:false}`: the client's existing submit-failure path restores its draft. Replaceable state reports retain their latest value until capacity returns. Other notifications and control requests that exceed their limits disconnect the client with an error. Concurrent resyncs share one refresh. Writes under pressure share one drain promise; a peer that stops reading beyond the output limit is disconnected rather than retaining unlimited replies.

**Process model.** The terminal client is the process the user starts (`crates/octocode-tui/src/launcher.rs`). For a terminal session it creates a socketpair, starts Node (the bundle's `cli.js`, or `OCTOCODE_CLI`; the Node program is `OCTOCODE_NODE`) as the host with the other end as its fd 3 and `OCTOCODE_TERMINAL_HOST_FD=3` in its environment, and runs the UI in its own process over its end. The terminal belongs to the client: the host gets no stdin, its stdout and stderr are read by the client and printed after the terminal is restored, and it runs in a process group of its own so terminal signals reach only the client. There is no listening socket and no path, so no other process can attach. Print, RPC, ACP, commands, `--help`, `--version` and piped input are Node's alone: the client replaces itself with Node (`exec`). Which starts those are is listed by TypeScript (`fixtures/launch-routes.json`, from `cli/launch-routes.ts`).

When the client ends it shuts the channel, gives the host 3 s to dispose, then stops it (TERM, then KILL after 1 s) and reaps it. A host that exits or crashes under a running client makes the client restore the terminal first, then print the host's stderr tail and its exit status, and exit with the host's code (128 + signal for a signal). A client that is killed by force takes the host with it.

The client starts with `--ipc-fd <fd>` and `--pre-session` (the launcher passes them to itself; the first host frame with a session ends the pre-session state, §3.10) and resolves the screen mode and image probing before the host speaks: `--tui-mode`, then the folder's `.octocode/settings.json`, then the global settings. The host's own values win once its `host.meta` arrives.

| Argument             | Meaning                                                                                                                              |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `--ipc-fd <fd>`      | the inherited fd that carries the frames (a development run may pass any socket fd)                                                  |
| `--images`           | probe the terminal for an image protocol at startup, before reading input                                                            |
| `--debug-log <file>` | append rendering diagnostics and frames the client drops without acting on, see below (the launcher passes `OCTOCODE_TUI_DEBUG_LOG`) |
| `--theme <file>`     | a theme JSON file for `--demo`                                                                                                       |
| `--pre-session`      | draw only the host's dialogs until the host sends a session (§3.10)                                                                  |
| `--demo`             | scripted standalone mode for development                                                                                             |

**Debug log.** Off unless `OCTOCODE_TUI_DEBUG_LOG=<file>` is set where the host runs; the host passes the resolved path as `--debug-log` (the client reads no environment and no settings). The file is created private to the user and appended to, one line per drop or rendered frame, written by a thread of its own: `<unix ms> <kind> key=value ...`, with kinds, ids and sizes only, never message text. Kinds: `frame.unknown` (`type`, `bytes`: a frame of a type this client does not know), `event.unknown` (`type`, `bytes`: an application event of an unknown type), `event.other_session` (`session`, `sequence`: an event of another session), `response.unknown_id` (`id`, `ok`, `bytes`: a response nobody waits for), and `log.overflow` (`dropped`: lines lost while the writer was behind). A file that cannot be opened is one warning notice, and the client runs without the log.

**Rendering diagnostics.** `render.frame` records `renderUs`, `cells`, `visibleCells`, `layoutBuilds`, `layoutRepaints`, and `indexRebuilds`. Time covers client rendering before terminal output. Counts describe the work done by that frame, except the loaded and visible cell totals. No message text or arguments are recorded.

**Client checks at startup** (`crates/octocode-tui/src/app/ipc.rs`). The fd must not be 0, 1 or 2; `fstat` must report a socket and `getsockopt` a stream socket, else the client exits with an error. It sets `FD_CLOEXEC` before spawning anything, so `$EDITOR` and other children never inherit the channel, then wraps the fd as one tokio `UnixStream`. No other fd carries frames.

**Framing.** UTF-8 JSON, one object per line, `\n`-terminated. Both sides ignore blank lines. A client line longer than 32 × 1024 × 1024 characters closes the channel and ends the client. The host's writes wait for the client when it reads slower than the host writes; nothing is dropped while the client lives.

**Platform and availability.** Unix only. The launcher reports a missing Node entry or Node program and exits with 1. With no model available the client starts and the host opens the provider page (`page` request, §4.7). Sign-in, `/providers`, `/logout`, `/models`, `/share`, `/bug` and `/debug` are host flows that ask the client for `page`, `select`, `input` (`secret` for keys) and `editor` dialogs, and answer a submit with `ran`, `refused` or `report`.

**Environment.** Behavior switches reach the client in host frames, not through its environment. The host reads `OCTOCODE_TUI_KITTY` into `interaction.kitty`, `OCTOCODE_TUI_ESC_TIMEOUT` and `OCTOCODE_TUI_PASTE_TIMEOUT` into the two timeouts, `OCTOCODE_IMAGE_PROTOCOL` into `terminal.imageProtocol`, and `NO_COLOR` and the other colour switches into `terminal.colorMode`.

## 2. Compatibility

Both sides speak one version. The client sends `protocol: 2`; the host accepts no other value and ends the session with an error (§3.1).

- The host validates every client frame against the closed schemas (`additionalProperties: false`): an unknown field, type or command is refused (§6).
- **Numbers.** The client reads every count as an unsigned integer: a whole number from 0 up to the Rust type's largest value (`u16` 65535, `u32` 4294967295, `u64` 9007199254740991, the largest integer JSON carries exactly). The host rounds down and clamps the counts it sends (token totals, `context.window`, `compactAt`, settings such as `imageWidthCells`, dialog `timeout`, ask `timeoutSeconds` and `previewLines`, backlog counts) and, in development and test, checks every frame it writes against its schema. A fractional or oversized number fails the whole frame in the client.
- The client decodes leniently: unknown fields are ignored and missing ones take the defaults of `core/settings-defaults.ts`. An unknown frame type, `ui.request` method, submit outcome, event, phase, content block or display block decodes to an explicit `Unknown` value instead of failing the line.

## 3. Handshake and lifecycle

1. **Hello.** The client's first line is `hello`. No valid `hello` within 5 s, another first frame, or another `protocol` is a failed handshake: the host sends the client SIGTERM (SIGKILL after 2 s) and ends the session with an error.
2. **Greeting.** The host answers, in this order, `host.meta` (which carries every setting) and `host.commands`. It then binds the session's features in `terminal-client` mode with the client-mode `SessionUI` (§4.7), opens the application connection with `{sessionId, origin: "terminal"}` and forwards every `ApplicationFrame`, starting with a `snapshot`. `host.footer` follows the connection, `host.queue` follows the snapshot, and both are resent as their sources change. Until the session is bound, the host answers only `ui.response` and `ui.hold`; other client frames wait.
3. **Startup inputs** go out once, after the snapshot: startup notices, diagnostics and the model-fallback message as `ui.request notify`, then the initial message with its images and each `-m` message as prompts, one run after another.
4. **Resends.** The client replaces each of these wholesale.

   | Frame           | Resent when                                                                                                                                                              |
   | --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
   | `host.meta`     | any field moves: a setting, the session name, theme, keybindings after a reload, terminal capabilities after a settings change, multiplexer facts once tmux has answered |
   | `host.commands` | after a reload or rebind; when a model or thinking-level change moves its argument values                                                                                |

5. **Rebind** (after `/new`, resume, fork, clone, import). The host closes the connection, clears what the old features drew (footer statuses, widgets, the working row's text and indicator), binds the new session, sends `host.meta` (new `sessionId` and `startup.reason`), `host.commands` and `host.footer`, connects without a cursor (a `snapshot` first), then sends `host.queue`. The outgoing session's queued messages become held input with `carried: true` (§4.6). The client ignores events whose `cursor.sessionId` is not its session until that snapshot arrives.
6. **Resync.**
   - The application stream sends `resync` (`overflow` or `session-changed`): the host forwards it, reopens the connection without a cursor, so the next frame is a `snapshot`, then sends `host.queue`.
   - The client sends `resync`: the host reopens the connection the same way, then resends `host.meta`, `host.commands`, `host.footer`, `host.queue` and the `ui.request` of every dialog still open, under its id.
   - A frame that does not decode asks for one resync. The client remembers every kind that failed, until a frame of that kind applies: a kind that fails again (the host resends the same `host.meta` or `host.footer` after the snapshot) does not ask again, so two bad kinds at once ask twice in all, not in turn without end. Each such kind shows one error notice and keeps its last good state.
   - The client drops its cursor on a resync and accepts only a `snapshot` after it.
7. **Crash.** The client exits non-zero or by a signal after the handshake, without a shutdown the host asked for: open dialogs resolve cancelled, the features are torn down as a reload does, and the host exits with an error that names the exit code or signal. After a signal death the host turns the client's terminal modes off itself.
8. **Signals to the host.** SIGTERM to the client (SIGKILL after 2 s), every pending dialog cancelled, the runtime disposed, DB writers drained, exit with the signal's code. A second signal exits at once.
9. **Exit.** The client exits after a `submit` outcome `exit`, or on SIGTERM from the host when a feature asks for shutdown (the host waits for the running reply first). Before leaving it drains terminal input for up to 1000 ms and, when `host.meta.settings.fullscreenExitOutput` is `transcript`, prints its transcript to the main screen. A client still running 5 s after it closed its channel gets SIGTERM. After the client exits the host disposes the runtime, prints `To resume this session: <cmd>` and drains DB writers.

### 3.10 Before a session (`--pre-session`)

Folder trust, first-time setup and the `--resume` picker are asked before any session exists. The client starts with `--pre-session` (`modes/rust-tui/pre-session.ts` is the host's side). The handshake is §3.1 and §3.2 without the session: `hello`, then `host.meta` (the settings, keybindings and theme; no `sessionId` or `startup`), and no application connection, `host.commands`, `host.footer` or `host.queue`. The client draws only the host's dialogs over a blank screen, and prints no exit transcript.

One client serves every question of a start, so the screen does not redraw between them; the host sends `ui.request` dialogs one after another, and closes the client before it prints anything for the person and before the session starts (a client left idle for 1.5 s is closed too):

| Question                                                       | Request                                                    | Host serves                                                                                                                                                                                           |
| -------------------------------------------------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Folder trust                                                   | `trust` (§4.7)                                             | nothing more                                                                                                                                                                                          |
| Worktree trust, a yes/no question, a live-session confirmation | `confirm`, `select`                                        | nothing more                                                                                                                                                                                          |
| First-time setup                                               | `themeSelect`, then `select` for the analytics choice      | `theme.set{preview: true}` is answered with a `host.meta` in the previewed theme and `response{ok}`; a theme that is not installed, and every `theme.set` without `preview`, is `response{ok: false}` |
| `--resume`                                                     | `pickSession` (search, all-folders toggle, rename, delete) | `sessions.list`, `sessions.remove`, `sessions.rename` by the picker's id                                                                                                                              |

Every other request with an `id` is answered `response{ok: false}`; other frames are ignored. The host decides what is saved: the client never writes a setting. When the questions are done the host stops the client (SIGTERM, SIGKILL after 2 s); a closed channel is its normal end too. The client for the session starts after this one has restored the terminal. When stdout is not a terminal, or the client is not available, the host asks the same questions as numbered lines in the plain terminal.

## 4. Host → client

| Frame                                    | Sent                                                                |
| ---------------------------------------- | ------------------------------------------------------------------- |
| `snapshot`, `event`, `resumed`, `resync` | the application stream, verbatim (§4.1)                             |
| `host.meta`                              | after `hello`, on change, on rebind and client resync               |
| `host.footer`                            | on every footer change                                              |
| `host.commands`                          | after `host.meta`, on reload, rebind and argument-value changes     |
| `host.queue`                             | on every queue change                                               |
| `ui.request`, `ui.dismiss`               | as features and the bridge ask                                      |
| `notify`                                 | when the notification policy fires                                  |
| `response`                               | once per client frame that is answered (§4.9)                       |
| `report`                                 | when a report block the host is still writing gets its text (§4.10) |
| `host.tick`                              | about once a second while a run is active (§4.12)                   |
| `host.nextSteps`                         | once after an eligible successful terminal run (§4.13)              |

### 4.1 Application frames

The host forwards every `ApplicationFrame` (`ApplicationFrameSchema`, `packages/contracts/src/application.ts`) unchanged: `snapshot`, `event` (with `fromSequence?`), `resumed`, `resync{reason: "overflow"|"session-changed"}`. The client mirrors `ApplicationStream` (`packages/projections/src/application-stream.ts`): it checks `cursor.epoch` and `cursor.sequence`, accepts coalesced deltas by `fromSequence`, measures `message.delta` lengths in UTF-16 code units, and sends `resync` on any mismatch. A malformed known frame becomes a notice plus a client `resync`.

Shapes the client relies on (`protocol/application.rs`, `protocol/display.rs`):

- **Phase**, tagged by `state`: `blocked{title}`, `working{activity?}`, `waiting{agents, queued, bash, external, names?{agents[], bash[]}}`, `resuming{label?}`, `scheduled{timers, id, dueAt?, label?}`, `stopped{open: string[]}`, `failed{error, open?}`, `done`, `idle`.
- **Tool display blocks**, tagged by `type`: `text{text, preview?, tone?, full?}`, `output{text, command?, exitCode?, signal?, timedOut?, full?}`, `diff{text, files[{path, operation, from?, additions, removals, patch}]}`, `list{text, items[{text, state?, tone?, detail?}]}`, `fields{text, entries[{label, value}]}`, `markdown{text, full?}`, `path{text, label, path}`. An unknown `{type, text}` draws its `text`.
- **Activity**: `id`, `kind`, `at`, `text`, `source: "session"|"live"`, `entryId?`, `data?`, `full?`, `fullText?`, `outcome?: "failed"`. Only the activities `isTerminalActivityRow` accepts (`terminal-activity.ts`, mirrored by `Activity::is_terminal_row`) draw transcript rows: failures, notices, a `!` command's live output, wakes, a retry series that did not succeed, a compaction the user cancelled, and the feature lines (`octocode-turn`, backlog, notice, memory pass, compaction note). The rest shows in the footer or the working row, or not at all.
- **`command.receipt`**: `{receipt{id, status: "accepted"|"completed"|"failed", message?, withdrawn?}}`.
- Dialogs come only from `ui.request` (§4.7). `session.awaiting` feeds the phase, title and footer state; it never opens a layer.

### 4.2 `host.meta`

```json
{
	"type": "host.meta",
	"protocol": 2,
	"version": "1.3.0",
	"cwd": "/w",
	"home": "/Users/me",
	"sessionId": "…",
	"sessionName": "…",
	"sessionFile": "/…/session.jsonl",
	"theme": {
		"name": "octocode-dark",
		"appearance": "dark",
		"colors": { "accent": "#7aa2f7" },
		"terminal": { "appearance": "dark" }
	},
	"settings": { "reducedMotion": false, "…": "…" },
	"startup": { "reason": "startup", "hasMessages": false },
	"keybindings": { "app.tools.expand": ["ctrl+o"] },
	"platform": "darwin",
	"terminal": {
		"hyperlinks": true,
		"images": false,
		"colorMode": "truecolor",
		"kittyPlaceholders": false,
		"multiplexer": { "kind": "tmux", "passthrough": true, "clientTerm": "xterm-ghostty" }
	}
}
```

| Field                                     | Type                                                   | Meaning                                                                                                                                                                                            |
| ----------------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `protocol`                                | `2`                                                    | the bridge protocol version                                                                                                                                                                        |
| `nextSteps`                               | true?                                                  | terminal next-message offers are enabled for this connection (§4.13)                                                                                                                               |
| `version`                                 | string                                                 | the Octocode version                                                                                                                                                                               |
| `cwd`                                     | string                                                 | the runtime's working folder                                                                                                                                                                       |
| `home`                                    | string?                                                | the user's home folder                                                                                                                                                                             |
| `sessionId`, `sessionName`, `sessionFile` | string?                                                | the bound session                                                                                                                                                                                  |
| `theme.name`                              | string                                                 | the theme the setting (or a preview) resolves to for the terminal's appearance and colour mode; the `system` theme when the named one does not load                                                |
| `theme.appearance`                        | `"dark"`\|`"light"`?                                   | the theme's own appearance, else the terminal's                                                                                                                                                    |
| `theme.colors`                            | `{ [token]: "#rrggbb" }`                               | every token resolved, `vars` included; the client resolves nothing. A `dim` token holds its colour before it is made faint; a `defaults` token holds the terminal colour the host assumed          |
| `theme.dim`                               | string[]?                                              | foreground tokens drawn faint (SGR 2) over their colour                                                                                                                                            |
| `theme.defaults`                          | string[]?                                              | tokens that follow the terminal's own foreground or background, which the client knows from its own probe                                                                                          |
| `theme.indexed`                           | `{ [token]: 0..255 }`?                                 | tokens whose theme value is a palette index, drawn as that index so the terminal's own palette picks the colour, and never blended; `colors` holds its xterm colour for a client that ignores this |
| `theme.terminal`                          | `{appearance: "dark"\|"light"}`?                       | the terminal's appearance as the client reported it, else the host's `COLORFGBG` reading; absent when neither says                                                                                 |
| `settings`                                | `HostSettings`                                         | every display setting the client draws with (§4.3); a setting change sends one new `host.meta`                                                                                                     |
| `startup.reason`                          | `"startup"`\|`"new"`\|`"resume"`\|`"fork"`\|`"reload"` | why this session started                                                                                                                                                                           |
| `startup.hasMessages`                     | boolean                                                | the session already has messages                                                                                                                                                                   |
| `startup.backlog`                         | `{items, epics, closed}`?                              | backlog counts read at session start; `items` and `epics` are `{backlog, todo, ongoing, done}` integers. Absent on a reload and when there is no board                                             |
| `keybindings`                             | `{ [actionId]: string[] }`                             | the resolved keymap; key ids as in `keybindings.json`                                                                                                                                              |
| `platform`                                | string?                                                | `process.platform`, or `wsl` under WSL                                                                                                                                                             |
| `terminal.hyperlinks`                     | boolean                                                | OSC 8 links are supported, after the settings' capability overrides                                                                                                                                |
| `terminal.images`                         | boolean                                                | `showImages` is on and an image protocol is known                                                                                                                                                  |
| `terminal.imageProtocol`                  | `"kitty"`\|`"iterm2"`\|`"sixel"`?                      | detected or forced; `sixel` only with `settings.extras` and `OCTOCODE_IMAGE_PROTOCOL=sixel`                                                                                                        |
| `terminal.multiplexer`                    | object?                                                | absent outside a multiplexer                                                                                                                                                                       |
| `terminal.multiplexer.kind`               | `"tmux"`\|`"screen"`\|`"zellij"`                       | which one                                                                                                                                                                                          |
| `terminal.multiplexer.passthrough`        | boolean                                                | a DCS passthrough reaches the outer terminal: tmux with a live session whose pane allows it, screen inside a session, never zellij                                                                 |
| `terminal.multiplexer.clientTerm`         | string? (≤ 128)                                        | tmux: the attached client's terminal name                                                                                                                                                          |
| `terminal.colorMode`                      | `"none"`\|`"16color"`\|`"256color"`\|`"truecolor"`     | the colour depth to draw with                                                                                                                                                                      |
| `terminal.kittyPlaceholders`              | boolean                                                | Kitty image placeholders are supported                                                                                                                                                             |

### 4.3 `HostSettings`

`host.meta.settings` (`TerminalHostSettingsSchema`), with defaults as in `core/settings-defaults.ts`. No other frame carries settings:

| Field                                                                           | Type                                                                | Meaning                                                                                                                                  |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `reducedMotion`                                                                 | boolean                                                             | true whenever screen-reader mode is on                                                                                                   |
| `screenReader`                                                                  | boolean                                                             | screen-reader mode                                                                                                                       |
| `showTerminalProgress`                                                          | boolean                                                             | write the terminal's progress indicator                                                                                                  |
| `quietStartup`                                                                  | `true`\|`false`\|`"header"`                                         | `false` under `--verbose`, whatever the setting says                                                                                     |
| `hideThinkingBlock`, `showImages`                                               | boolean                                                             |                                                                                                                                          |
| `imageWidthCells`                                                               | integer 1 to 65535                                                  | preferred inline image width in cells; the client draws images at most that wide (never wider than the terminal less 2, and at most 500) |
| `outputPad`                                                                     | 0\|1                                                                |                                                                                                                                          |
| `editorPaddingX`                                                                | integer 0 to 65535                                                  |                                                                                                                                          |
| `autocompleteMaxVisible`                                                        | integer 1 to 65535                                                  |                                                                                                                                          |
| `doubleEscapeAction`                                                            | `"fork"`\|`"tree"`\|`"none"`                                        |                                                                                                                                          |
| `treeFilterMode`                                                                | `"default"`\|`"no-tools"`\|`"user-only"`\|`"labeled-only"`\|`"all"` | the filter `/tree` opens with (another name is `default`)                                                                                |
| `codeBlockIndent`                                                               | string                                                              |                                                                                                                                          |
| `mermaidRendering`                                                              | `"off"`\|`"final"`                                                  | optional (`"final"`): `markdown.mermaid`; `final` draws Mermaid fences as diagrams once a reply is final, `off` as code                  |
| `wheelScrollLines`                                                              | `"auto"`\|integer ≥ 1                                               |                                                                                                                                          |
| `copyOnSelect`, `emojiMarks`, `toolBands`, `surfaceFills`, `showHardwareCursor` | boolean                                                             |                                                                                                                                          |
| `externalEditor`                                                                | string                                                              | the resolved editor command (`$VISUAL`, `$EDITOR` and the platform default filled in); empty means none                                  |
| `fullscreenExitOutput`                                                          | `"transcript"`\|`"resume-hint"`                                     | what the client prints on the main screen after it exits                                                                                 |
| `extras`                                                                        | boolean                                                             | `terminal.rustTuiExtras`: context menus, middle click, the horizontal wheel, sixel and half-block images, the image preview              |
| `hover`                                                                         | boolean                                                             | row hover and tooltips: on, except inside a multiplexer and in screen-reader mode                                                        |
| `frameQueueLimitBytes`                                                          | integer ≥ 1\|`null`                                                 | `null` means no limit                                                                                                                    |
| `interaction.wheelModel`                                                        | `"per-line"`\|`"per-notch"`                                         | how the terminal reports the wheel                                                                                                       |
| `interaction.scrollbar`                                                         | `"auto"`\|`"always"`\|`"hidden"`                                    |                                                                                                                                          |
| `interaction.kitty`                                                             | boolean                                                             | Kitty keyboard flags may be negotiated                                                                                                   |
| `interaction.escTimeoutMs`, `interaction.pasteTimeoutMs`                        | integer ≥ 0                                                         | key-parsing timeouts                                                                                                                     |
| `interaction.mouseNotices`                                                      | `{on, off, selectionHint}` strings                                  | the notices a mouse-capture toggle and a selection attempt show, worded by the host with the user's keybindings                          |

### 4.4 `host.footer`

```json
{
	"type": "host.footer",
	"branch": "main",
	"statuses": [{ "key": "octocode-plan", "text": "plan r2", "tone": "accent" }],
	"state": {
		"model": "claude-x",
		"kind": "subscription",
		"thinking": "high",
		"context": { "percent": 34.2, "window": 271000, "compactAt": 200000 },
		"usage": { "input": 120000, "cacheRead": 80000, "cacheWrite": 0, "output": 9000, "cost": 1.24, "unpriced": false },
		"planBilled": { "replies": 3, "cost": 2.1 },
		"reported": ["agent-1"],
		"live": [{ "id": "agent-2", "billing": "metered", "cost": 0.3, "unpriced": false }],
		"quota": { "label": "5h", "usedFraction": 0.92, "resetsAt": 1764600000000 },
		"running": true,
		"activity": { "tone": "working", "state": "running", "label": "Working" },
		"activitySince": 1764600000000,
		"compactions": 1,
		"cwd": "/w",
		"home": "/Users/me",
		"sessionName": "fix login",
		"chip": { "icon": "⏵⏵", "mode": "full", "counters": "12 actions · 2 ⚠", "key": "shift+tab" },
		"githubToken": true
	}
}
```

| Field        | Type                 | Meaning                                                                                                                                                            |
| ------------ | -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `branch`     | string\|`null`       | the git branch; `null` outside a repository or on a detached HEAD                                                                                                  |
| `statuses[]` | `{key, text, tone?}` | the statuses features set with `SessionUI.setStatus`, the only route they reach the client by; `tone` is `accent`, `muted`, `dim`, `success`, `warning` or `error` |
| `state`      | `FooterState`        | what the footer feature publishes through `SessionUI.setFooterState`; before it publishes, `{usage: zeros, cwd}`                                                   |

`FooterState` (`TerminalFooterStateSchema`): `usage{input, cacheRead, cacheWrite?, output, cost, unpriced}` and `cwd` are required. Optional: `githubToken`, `model`, `kind`, `thinking`, `context{percent: number|null, window, compactAt?}`, `planBilled{replies, cost}`, `reported: string[]`, `live[{id, parentId?, cost, unpriced, billing?: "plan"|"metered"}]`, `quota{label, usedFraction, resetsAt?}`, `running`, `activity{tone, state, label}`, `activitySince` (ms since the epoch at which `activity` last changed state), `compactions`, `home`, `sessionName`, `chip{icon, mode, counters, key}`.

### 4.5 `host.commands`

```json
{
	"type": "host.commands",
	"commands": [
		{
			"name": "compact",
			"aliases": [],
			"description": "Summarize older turns to free context",
			"argumentHint": "[instructions]",
			"argumentValues": [],
			"source": "builtin"
		}
	]
}
```

| Field            | Type                                              | Meaning                                                                                                                                                                              |
| ---------------- | ------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `name`           | string                                            | without the slash                                                                                                                                                                    |
| `aliases`        | string[]                                          | other names that run this command; an alias has no row of its own                                                                                                                    |
| `description`    | string                                            |                                                                                                                                                                                      |
| `argumentHint`   | string?                                           |                                                                                                                                                                                      |
| `argumentValues` | string[]                                          | what the argument completes to: live values for `model`, `effort`, `resume`, `agents`, `permissions` and `plan`, a feature command's own completions, else the built-in's fixed list |
| `argumentKind`   | `"path"`?                                         | the argument is a file path                                                                                                                                                          |
| `source`         | `"builtin"`\|`"extension"`\|`"prompt"`\|`"skill"` |                                                                                                                                                                                      |
| `sourceTag`      | string?                                           | the menu's scope tag (`u`, `p`, `t:…`); absent for built-in and Octocode's own commands                                                                                              |
| `triggers`       | string[]? (≤ 64 words of ≤ 64 chars)              | skill rows only: the words that point to the skill (its name parts and declared plain-word triggers); a word typed in the prompt names the skill                                     |

Order: `SLASH_MENU_ORDER` first, then the rest in registration order, skills last. Built-ins that need the native features are omitted without them; skill rows are omitted when skill commands are off. The client completes and ranks; the host runs.

### 4.6 `host.queue`

```json
{
	"type": "host.queue",
	"items": [
		{ "id": "q1", "mode": "steer", "text": "fix the test", "imageCount": 0, "source": "interactive", "carried": false },
		{
			"id": "held-1",
			"mode": "steer",
			"text": "and the docs",
			"imageCount": 0,
			"source": "interactive",
			"carried": false
		},
		{
			"id": "q2",
			"mode": "followUp",
			"text": "then run lint",
			"imageCount": 1,
			"source": "feature",
			"held": true,
			"carried": false
		}
	],
	"compacting": true
}
```

The whole queue, resent on every change. It is the only source of the queue: the client reads no other frame for it (`queue.changed` stays in the stream for other consumers; the client takes nothing from it, and the snapshot's queue previews are not read).

| Field        | Type                                                                                         | Meaning                                                                                                                                                                                                 |
| ------------ | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `items`      | `{id, mode: "steer"\|"followUp", text, imageCount, source, held?: true, carried: boolean}[]` | every queued message in delivery order: the steering ones, then the follow-ups, the bridge's own lines after the session's of a kind. `text` is whole. `held` is set while the person edits the message |
| `compacting` | boolean                                                                                      | the session is compacting                                                                                                                                                                               |

An item is the session's own (`carried: false`, an opaque id) or one the bridge holds (`held-N` id): typed during compaction or while startup inputs run (`carried: false`, sent when that ends), or carried over a session switch (`carried: true`, sent by `submit{text: ""}`). `imageCount` is an integer 0 to 4294967295; `source` is `interactive`, `rpc` or `feature` (a feature queued it).

The queue list takes its ids and texts from `items` and reaches any item through `rpc` and `invoke` (§5.2, §5.3); a hold or release of any item publishes the queue again.

### 4.7 `ui.request` and `ui.dismiss`

`{ "type": "ui.request", "request": {...} }` carries one request; `{ "type": "ui.dismiss", "id": "<request id>" }` closes a dialog the host resolved itself (answered elsewhere, aborted, timed out). Requests come from the client-mode `SessionUI` (`session-ui.ts`, over `createSessionUI`) and from the bridge's own dialogs (`dialog.ts`).

`request` is tagged by `method`; every variant has `type: "extension_ui_request"` and `id`. Dialog methods (`TERMINAL_DIALOG_METHODS`) open one layer per `id` and are answered by `ui.response` (§5.4); the rest are fire-and-forget. `timeout` is milliseconds until the host closes the dialog with its default; the host counts it down and `ui.hold` stops it (§5).

| `method`              | Dialog | Fields                                                                                                                                                                                                                                                                                                                                      | Answer and notes                                                                                                                                                                                                                                                |
| --------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `select`              | yes    | `title`, `options: string[]`, `timeout?`, `permission?: {toolCallId?, toolName?, action?, targets: string[], allowOnce, rejectOnce}`, `approval?`, `ask?: AskView`                                                                                                                                                                          | `value` = one of `options` verbatim; any other value resolves as cancelled                                                                                                                                                                                      |
| `confirm`             | yes    | `title`, `message`, `timeout?`                                                                                                                                                                                                                                                                                                              | `confirmed`                                                                                                                                                                                                                                                     |
| `input`               | yes    | `title`, `placeholder?`, `secret?` (hides the typed text), `timeout?`                                                                                                                                                                                                                                                                       | `value`                                                                                                                                                                                                                                                         |
| `editor`              | yes    | `title`, `prefill?`, `timeout?`                                                                                                                                                                                                                                                                                                             | `value`                                                                                                                                                                                                                                                         |
| `ask`                 | yes    | `questions: Question[]` (≥ 1), `approval?`, `header?` (never shown), `timeout?`                                                                                                                                                                                                                                                             | `replies`, one per question                                                                                                                                                                                                                                     |
| `trust`               | yes    | `title`, `subject`, `body: string[]`, `detail`, `footnote?`, `rows: [{label, note?, value}]` (3 to 5), `armDelayMs`                                                                                                                                                                                                                         | the folder-trust prompt. `Not now` is the first row and selected; Enter is inert for `armDelayMs`. `value` = a row `value` (`folder`, `parent`, `grandparent`, `refuse`, `not-now`); a cancel or any other value counts as `not-now`                            |
| `themeSelect`         | yes    | `title`, `body?: string[]`, `rows: [{label, note?, value}]` (≥ 1)                                                                                                                                                                                                                                                                           | a list whose cursor previews each row as a theme (`theme.set{name: value, preview: true}` on every move); Enter answers the row `value`, Esc cancels. First-time setup asks it before a session                                                                 |
| `pickSession`         | yes    | `initialScope: "current"\|"all"`, `initialQuery?`, `onlySessions?: string[]`, `actions: string[]` (labels)                                                                                                                                                                                                                                  | the session picker; its rows come through `sessions.list{picker}`. `value` = a listed session `path`, with `action?` = one of `actions`                                                                                                                         |
| `page`                | yes    | `title`, `notes?`, `alerts?`, `facts?: [{label, value}]`, `sections: [{heading, rows: [{id, name, detail?, badge?, tone?, keys?: {[key]: verb}}], empty?}]`, `hints?: [key, verb, rank?][]`, `nested?`, `enter?`, `legend?: ("ready"\|"attention"\|"broken"\|"off")[]`, `initialId?`, `keys?: string[]`, `leaveOn?: string[]` (single keys) | a native command page. `value` = a row `id`, with `key?` when a row or page key was pressed; an id or key the page did not offer resolves as cancelled; a `leaveOn` key closes the page as cancelled and is typed into the prompt, whose draft stays            |
| `notify`              | no     | `message`, `notifyType?: "info"\|"warning"\|"error"`, `owner?` (≤ 128), `link?: {url, label?}`                                                                                                                                                                                                                                              | a transcript notice. A notice whose `owner` equals the owner of the transcript's last row replaces that row (the host's status lines share the owner `status`). `link` is an http(s) URL drawn after `message` as a hyperlink, `label` shown instead of the URL |
| `setWidget`           | no     | `widgetKey`, `widgetLines?: string[]` (absent removes), `widgetPlacement?: "aboveEditor"\|"belowEditor"`                                                                                                                                                                                                                                    | a text widget                                                                                                                                                                                                                                                   |
| `setTitle`            | no     | `title`                                                                                                                                                                                                                                                                                                                                     | the terminal title; the client composes none                                                                                                                                                                                                                    |
| `set_editor_text`     | no     | `text`, `prepend?: true`                                                                                                                                                                                                                                                                                                                    | replaces the draft; with `prepend`, `text` goes ahead of the draft, blank parts dropped and the rest joined by a blank line                                                                                                                                     |
| `open_view`           | no     | `view` (as an `open` outcome's), `query?`                                                                                                                                                                                                                                                                                                   | opens the client's own view as an `open` outcome does; the host sends it where a flow it runs in the background ends in a client view (the model picker after a sign-in, searching `provider/`)                                                                 |
| `run_foreground`      | no     | `command`, `args`                                                                                                                                                                                                                                                                                                                           | suspends the client, runs the program in the foreground like `$EDITOR`, waits for it and restores the screen; the host sends it where a terminal editor was chosen (`/diff --editor`, `/links`)                                                                 |
| `setWorkingMessage`   | no     | `message?`                                                                                                                                                                                                                                                                                                                                  | the working row's text; absent restores the default                                                                                                                                                                                                             |
| `setWorkingIndicator` | no     | `frames?: string[]`, `intervalMs?` (≥ 1)                                                                                                                                                                                                                                                                                                    | the working row's indicator; no fields restores the default, `frames: []` hides it                                                                                                                                                                              |

`AskView` (`TerminalAskViewSchema`): `{question, meta?: string[], body?: {text, label?, previewLines?, collapsible?}, notes?: {text, tone: "muted"|"warning"}[], options: {label, description?, recommended?, tone?: "danger"}[], writeIn?: {label, title, placeholder?} | false, multiSelect?, timeoutSeconds?}`.

The client answers an unknown `method` that carries an `id` with `cancelled: true`, so the host never waits on a dialog the client cannot draw.

### 4.8 `notify`

`{ "type": "notify", "sequence": "\u001b]9;Octocode: answer ready: done\u0007" }`

`sequence` is a notification escape the host built (`SessionUI.signalTerminal`); the method, the focus and idleness rules and the debounce are the host's. The client writes it unchanged between frames, and only when it is a BEL, one or more OSC 9, 777 or 99 strings (never `9;4`, the progress bar), or such strings inside one tmux passthrough (`ESC P tmux;` … `ESC \`) followed by a BEL. Anything else is dropped with an error notice. The client never writes a notification on its own.

### 4.9 `response`

```json
{ "type": "response", "id": "tui-7", "ok": true, "data": { } }
{ "type": "response", "id": "tui-8", "ok": false, "error": "Unknown frame type frobnicate" }
```

Every request frame (§5: the frames with a `response.data` entry) gets exactly one `response` with its `id`. `data` is per request type (`TerminalResponseDataSchemas`); `error` is one line, shown as a notice. The client ignores a `response` with an unknown id.

### 4.10 `report`

`{ "type": "report", "id": "…", "title": "Repository diff", "markdown": "…" }`

| Field               | Type              | Meaning                                                                       |
| ------------------- | ----------------- | ----------------------------------------------------------------------------- |
| `id`                | string (1 to 128) | the block to replace: the `id` of an earlier `submit` outcome `report` (§5.1) |
| `title`, `markdown` | string            | the block's new content                                                       |

A report block is local to the client, not part of the session. The host sends the frame after the `submit` response that created the block, when the text it was still reading is ready (`/btw`, `/diff`).

### 4.11 Panels, raw keys and editor hooks

What a feature draws or reads through the terminal itself. The host renders and decides; the client shows lines and forwards keys. Every frame here has a schema in `terminal-extension.ts`; a client that does not know them ignores them (§2). None is a request: no `response` follows.

| Frame                | Fields                                    | Meaning                                                                                                                        |
| -------------------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `panel.open`         | `id`, `title?`, `lines: string[]`         | `ui.custom`: a panel over the transcript with keyboard focus; `lines` are its rows with SGR styling                            |
| `panel.lines`        | `id`, `lines`                             | the panel's rows, replaced                                                                                                     |
| `panel.close`        | `id`                                      | the component finished (`done`) or was reset; the client closes the panel                                                      |
| `input.watch`        | `on: boolean`                             | `onTerminalInput`: while on, the client sends every key press as `input.key`                                                   |
| `editor.watch`       | `change`, `complete: boolean`             | the host wants `editor.change` events and answers Tab on a `!` line (`complete`); a client with `complete` off completes alone |
| `editor.suggestion`  | `text?: string`                           | ghost text: the whole suggested prompt; its untyped rest is dimmed after the cursor; no `text` clears it                       |
| `editor.completions` | `id`, `prefix`, `items: CompletionItem[]` | the answer to `editor.complete`; `CompletionItem` is `{label, insert, description?, kind?}`, `insert` replaces `prefix`        |

Panel text carries only SGR styling: the client drops every other escape and control character. The panel body size is reported (`panel.size`) so the host renders at that width. Esc and every other key go to the panel while it is open; the client closes it only on `panel.close`.

Ghost text shows only while the cursor ends the draft and the draft is a proper prefix of the suggestion. Right and End accept all of it; the word-right key accepts its next word.

One row from `editor.completions` is inserted at once; several open a list above the prompt (Tab and Enter accept, Esc closes); none leaves the client's own file completion to answer. An answer for a draft that changed since Tab, or for an old `id`, is dropped.

### 4.12 `host.tick`

```json
{ "type": "host.tick" }
```

A liveness beat, sent about once a second while a run is active and never while idle. It carries nothing. The client notes when any host frame last arrived; during a run with none for more than two seconds the working row adds `· host busy Ns`, so a busy host reads differently from a frozen client.

### 4.13 `host.nextSteps`

The global `terminal.nextSteps` setting defaults to on. A trusted, bound terminal host with a supported model advertises `host.meta.nextSteps: true` unless explicitly disabled. After the initial snapshot, the client can echo `nextSteps: true` on an idle editor `submit` with intent `send`. Omit it for commands, queued input or a host without the capability. The host checks the submission and provider independently. Headless runs and web submissions never opt in.

After forwarding the final assistant `message.completed` and successful `run.settled`, the host may send `{type: "host.nextSteps", sessionId, submitId, runId, messageId, steps}`. The provider adapter discards suggestions if the visible answer has fewer than 12 UTF-16 code units after trimming whitespace. Reasoning blocks do not count. The IDs identify the session, the original `submit.id`, the application run and the completed assistant message. The three ordered entries each contain a plain `label` (1–40 characters), `prompt` (1–240) and `reason` (1–140). This private bridge frame has no acknowledgement, history entry or replay.

The frame may arrive after the answer enters scrollback. If the final request has no draft payload and at least 120 Unicode characters of trimmed answer text, the terminal host can make one isolated background request to the same model. It has no tools or prior messages. Its 15-second deadline includes any local wait for capacity. New submissions, resynchronization and disconnect cancel the pending slot. A submission gets at most one frame regardless of the source of the drafts.

Display the offer once, above the unchanged empty editor, when the session is idle and the transcript is at the bottom. Each preview must fit in full. Left and Right select, Esc dismisses, and Enter leaves a preview open. Only Space on a visible selection inserts an undoable draft. A fresh submit sends it. Other typing, queued work, a competing dialog or completion, a new run, resync or session change discards the offer.

## 5. Client → host

Frames with a `response.data` entry are requests: each carries an `id` (1 to 128 chars) and gets one `response`. The others get none.

| Frame                 | Fields                                                                                                                                          | Host does                                                                                                                                                                                                                                                                                                       | `response.data`                                                                                                                    |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `hello`               | `protocol: 2`, `client: "octocode-tui"`, `terminal?: {appearance: "dark"\|"light"\|"unknown", colors?: TerminalColors}`                         | §3; a later `hello` changes nothing                                                                                                                                                                                                                                                                             | –                                                                                                                                  |
| `submit`              | `id`, `text` (≤ 64 000), `intent: "send"\|"followUp"`, `nextSteps?: true`                                                                       | the submit order (§5.1)                                                                                                                                                                                                                                                                                         | `SubmitOutcome`                                                                                                                    |
| `app`                 | `id`, `command`: `abort{runId}`, `setModel{provider, modelId}` or `setThinking{level}`, with `command.id` equal to `id` and `command.sessionId` | executes it on the terminal's connection                                                                                                                                                                                                                                                                        | `ApplicationReceipt` `{id, status, message?, withdrawn?}`; `withdrawn` texts go back to the editor                                 |
| `rpc`                 | `id`, `command` (an allowlisted `RpcCommand` without `id`)                                                                                      | §5.2                                                                                                                                                                                                                                                                                                            | the command's data, or `null`                                                                                                      |
| `invoke`              | `id`, `op`, `args`                                                                                                                              | §5.3                                                                                                                                                                                                                                                                                                            | the operation's result (`null` when it has none)                                                                                   |
| `ui.response`         | `response: {type: "extension_ui_response", id, ...answer}`                                                                                      | resolves the pending request `response.id` (§5.4); an unknown id is ignored                                                                                                                                                                                                                                     | –                                                                                                                                  |
| `ui.hold`             | `id` (a `ui.request` id)                                                                                                                        | stops that dialog's countdown: the timed `select`, `confirm`, `input`, `editor`, and an `ask`                                                                                                                                                                                                                   | –                                                                                                                                  |
| `history`             | `id`, `before?`, `activityBefore?`, `limit?` (≥ 1)                                                                                              | reads older transcript items                                                                                                                                                                                                                                                                                    | `{messages, tools, before?, hasMore, activities?, activityBefore?, hasMoreActivities?}`                                            |
| `asset.read`          | `id`, `assetId`                                                                                                                                 | reads the full content behind a preview                                                                                                                                                                                                                                                                         | `{asset, encoding: "base64"\|"utf8", data}`; missing → `ok: false`                                                                 |
| `sessions.list`       | `id`, `picker?` (an open `pickSession` id), `scope?: "current"\|"all"`, `all?: true`, `query?` (≤ 1000)                                         | lists the picker's sessions for `scope` (or `all`, default `current`), filtered to `onlySessions`. With `query`, rows that match only in their messages carry `extras[id].matchedTranscript`                                                                                                                    | `{sessions: SessionRow[], extras?: {[sessionId]: SessionExtras}}`. A listing without `picker` is defined; not sent by the client   |
| `sessions.remove`     | `id`, `picker`, `paths: string[]` (≥ 1)                                                                                                         | removes listed sessions, after the client's own confirmation                                                                                                                                                                                                                                                    | `{removed: string[], problems: string[], method?: "trash"\|"unlink"}`; a path the picker did not list is a problem line            |
| `sessions.rename`     | `id`, `picker`, `path`, `name` (1 to 1000)                                                                                                      | names one listed session; line breaks become spaces                                                                                                                                                                                                                                                             | the renamed `SessionRow`                                                                                                           |
| `settings.list`       | `id`, `scope?: "global"\|"project"`                                                                                                             | lists the settings catalog as `scope` holds it (`global` by default)                                                                                                                                                                                                                                            | `{settings: SettingRow[]}`                                                                                                         |
| `settings.set`        | `id`, `key`, `value`, `scope?`                                                                                                                  | writes one setting at `scope`, then sends one `host.meta`, which carries the settings, when anything in it moved                                                                                                                                                                                                | `{}`; a refusal is `ok: false` with the reason                                                                                     |
| `themes.list`         | `id`                                                                                                                                            | lists the themes                                                                                                                                                                                                                                                                                                | `{current, auto?: {lightTheme, darkTheme}, themes: [{name, path?, appearance?}]}`; `auto` is the pair a `light/dark` setting names |
| `theme.set`           | `id`, `name`, `preview?: true`, `auto?: {lightTheme, darkTheme}`                                                                                | applies a listed theme and sends `host.meta`; without `preview` saves it. With `auto` the saved setting is the pair, and `name` must be one of its two themes                                                                                                                                                   | `{}`                                                                                                                               |
| `open`                | `id`, `target`: an `https:`, `http:` or `mailto:` URL, or `file:///abs/path#L12` (optionally `:col`)                                            | opens it, only when the target (for a file, its absolute, cwd-relative or `~/` path) occurs in a frame the host sent this session                                                                                                                                                                               | `{}` when the host opened it; `{run: {command, args}}` for a terminal editor the client runs in the foreground                     |
| `permission.cycle`    | `id`                                                                                                                                            | steps the permission mode                                                                                                                                                                                                                                                                                       | `{changed: boolean}`; the chip arrives in the next `host.footer`                                                                   |
| `focus`               | `focused: boolean`                                                                                                                              | tells the notification policy                                                                                                                                                                                                                                                                                   | –                                                                                                                                  |
| `keypress-activity`   | none                                                                                                                                            | marks the user present; sent at most once per second while keys arrive                                                                                                                                                                                                                                          | –                                                                                                                                  |
| `terminal.appearance` | `appearance: "dark"\|"light"`, `colors?: TerminalColors`                                                                                        | re-resolves the theme and sends `host.meta` when it differs; sent when a re-probe on focus-in finds another appearance or other colours                                                                                                                                                                         | –                                                                                                                                  |
| `resync`              | `reason: string`                                                                                                                                | §3.6                                                                                                                                                                                                                                                                                                            | –                                                                                                                                  |
| `panel.key`           | `id`, `data: string`                                                                                                                            | §4.11: one key for an open panel as the terminal's byte sequence (`"\r"`, `"\x1b[A"`)                                                                                                                                                                                                                           | –                                                                                                                                  |
| `panel.size`          | `id`, `width`, `height`                                                                                                                         | §4.11: the cells a panel body has; sent when it changes                                                                                                                                                                                                                                                         | –                                                                                                                                  |
| `terminal.size`       | `columns`, `rows`                                                                                                                               | the terminal's size in cells, sent after `hello` and on every change; the host renders component widgets (`setWidget` with a component) at that width and sends them as `setWidget` lines                                                                                                                       | –                                                                                                                                  |
| `widget.click`        | `key`, `line`                                                                                                                                   | a left click on a row of a widget the host drew from a component (`setWidget`): `line` is the index in the lines the host sent (blank lines take no row, so it is not the screen row); the host passes it to the component's mouse handler, which may send new lines (the agents panel opens an agent's detail) | –                                                                                                                                  |
| `input.key`           | `data: string`                                                                                                                                  | §4.11: a key press while `input.watch` is on; the client has already acted on it                                                                                                                                                                                                                                | –                                                                                                                                  |
| `editor.change`       | `text`, `cursor` (UTF-16 index)                                                                                                                 | §4.11: the draft after a change, while `editor.watch.change` is on                                                                                                                                                                                                                                              | –                                                                                                                                  |
| `editor.complete`     | `id`, `text`, `cursor`                                                                                                                          | §4.11: Tab on a `!` line while `editor.watch.complete` is on; answered by `editor.completions` with the same `id`                                                                                                                                                                                               | –                                                                                                                                  |

The `/settings` list's `theme` row opens the client's own theme picker over the list (`themes.list`, `theme.set`) instead of editing a value; the host never asks the client to open a theme view.

`TerminalColors`: `{foreground?, background?, palette?}`, each colour `#rrggbb`, `palette` exactly 16 entries. They are what the client's OSC 10, 11 and 4 probes read; the host builds the `system` theme from them.

`SessionRow`: `{path, id, cwd, name?, nameSource?: "auto"|"goal", parentSessionPath?, created, modified, messageCount, firstMessage}`, dates as ISO strings. `SessionExtras`: `{live?, activity?, branch?, checkout?, cost?, files?, items?, agent?, children?, matchedTranscript?: true, worktree?}`.

`SettingRow`: `{key, label, description, kind: "boolean"|"enum"|"number"|"string"|"json", value, values?, section?, minimum?, maximum?, integer?, maxLength?}`. `values` lists what an `enum` cycles through; `minimum`, `maximum` and `integer` bound a `number`; `maxLength` bounds a `string`. A `json` row is a structured setting: `value` is its JSON text (`(unset)` when no file sets it), shown read-only.

The host answers requests concurrently, so a `submit` that opens a dialog can wait for its `ui.response`. Only `submit`, the queue-editing `rpc` commands and the queue `invoke` operations are answered one at a time, in arrival order.

### 5.1 `submit` and `SubmitOutcome`

The host runs the editor's submit order on the trimmed `text`, as terminal input (`submit.ts`):

1. **Empty.** With carried messages (§4.6): sends them and answers `sent` (`refused` during compaction). With none: `editor{text: ""}`.
2. **`/name`.** A line that does not run as a command (an unknown name, arguments to a built-in that takes none, a first word the command does not declare) answers `refused`; the same line submitted again is sent to the model as a literal message. A built-in runs its row of the slash table (`slash-table.ts`): a native handler, a host action, a client view or outcome, or, for commands that need a Node screen, a warning notice and `ran` (the editor clears). No built-in reaches the model as a prompt.
3. **`!` and `!!`.** User bash, `!!` excluded from context: `ran{command: "!"}`; while one runs: `refused`.
4. **During startup.** While the startup inputs have not finished and no run is going, a prompt is held and sent when they finish: `held`. A second line replaces it.
5. **During compaction.** A feature command runs at once (`ran`); other input is held until compaction ends: `held`.
6. **While streaming.** Queued with `intent` as its kind (`send` → `steer`): `queued{mode}`; a feature command runs at once (`ran`).
7. **Otherwise.** A prompt through the session's one prompt route (the same as every other typed line): the answer `sent` comes once the run has started, so a line typed meanwhile finds the run and steers it (6). When Esc stops the run before the prompt reached the transcript, the host puts the text back with `set_editor_text{prepend: true}` and a warning.

`SubmitOutcome`, tagged by `kind`:

| `kind`    | Fields                                   | Client does                                                                                                            |
| --------- | ---------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `sent`    | –                                        | clears the editor, adds the line to history                                                                            |
| `queued`  | `mode: "steer"\|"followUp"`              | as `sent`; the queue shows it                                                                                          |
| `held`    | –                                        | as `sent`; `host.queue` shows it                                                                                       |
| `ran`     | `command`, `message?`, `owner?`, `link?` | shows `message` as an info notice; `owner` and `link` as in `ui.request notify`                                        |
| `report`  | `title`, `markdown`, `id?`               | adds a local report cell; with `id`, a later `report` frame replaces it (§4.10)                                        |
| `open`    | `view`, `query?`                         | opens its own view: `model`, `thinking`, `tree`, `fork`, `settings`, `hotkeys`, `queue`, `commands`, `search`, `links` |
| `copy`    | –                                        | copies the last assistant message from its transcript, reading the full text through `asset.read` when it is truncated |
| `mouse`   | `capture?: boolean`                      | sets mouse capture (absent toggles) and shows the matching `mouseNotices` text                                         |
| `editor`  | `text`                                   | replaces the editor text                                                                                               |
| `exit`    | –                                        | exits (§3.9)                                                                                                           |
| `refused` | `message`                                | keeps the text in the editor and shows `message` as a warning                                                          |

### 5.2 RPC allowlist

`TERMINAL_RPC_COMMANDS`; each runs through the RPC mode's own handler as terminal input, except where the bridge answers it itself.

| `command.type`                  | Fields                               | Notes                                                                                                                                                                                                                                                                                                 |
| ------------------------------- | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `remove_queued`                 | `queueId`                            | on a `held-N` id: `{removed: boolean}`                                                                                                                                                                                                                                                                |
| `move_queued`                   | `queueId`, `direction: "up"\|"down"` | on a `held-N` id: `{moved: boolean}`, among lines of the same kind                                                                                                                                                                                                                                    |
| `clear_queue`                   | –                                    | `{steering, followUp}`: the session's queues, then the held lines by kind, each text whole; both are emptied. The client puts these texts back in the editor                                                                                                                                          |
| `get_tree`, `get_fork_messages` | –                                    | session content: the reply is redacted as the application stream is. `get_tree` answers `{nodes, leafId}` (`TerminalTreeDataSchema`): the nodes flat in preorder, each `{entry, label?, labelTimestamp?, parent}` with `parent` the index of its parent in `nodes` or `null`; there is no nested form |
| `fork`                          | `entryId`                            | the rebind starts the new session with `startup.reason: "fork"`                                                                                                                                                                                                                                       |
| `set_thinking_level`            | `level`                              |                                                                                                                                                                                                                                                                                                       |
| `cycle_thinking_level`          | –                                    | answered by the bridge: `{model?: "provider/id", thinkingLevel}`, with a status notice                                                                                                                                                                                                                |
| `get_available_thinking_levels` | –                                    | `{levels}`                                                                                                                                                                                                                                                                                            |
| `abort_retry`, `abort_bash`     | –                                    |                                                                                                                                                                                                                                                                                                       |

Any other RPC type is refused before it reaches the bridge, with `RPC <type> is not available to the terminal client: <what to use>` (`describeTerminalClientFrameError`): typed input goes through `submit`, `abort` and `set_model` through `app`, session and settings changes through their `/` commands, `settings.set` or `sessions.remove`, and the transcript comes only through the application stream.

### 5.3 `invoke` allowlist

`TERMINAL_INVOKE_OPERATIONS`, a subset of the session's `APPLICATION_OPERATIONS`. `args` is checked per operation (`TerminalInvokeArgsSchemas`): a frame whose arguments do not fit is refused before the bridge sees it.

| `op`                 | `args`                                                                                                 | `response.data`                                                                                                                                                                                                      |
| -------------------- | ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `navigateTree`       | `[entryId]` or `[entryId, {summarize?, customInstructions? (≤ 64 000), replaceInstructions?, label?}]` | the session's result                                                                                                                                                                                                 |
| `abortCompaction`    | `[]`                                                                                                   | `null`                                                                                                                                                                                                               |
| `stopActiveWork`     | `[]`                                                                                                   | `{withdrawn: string[]}`: the session queues and held lines taken in the same tick as the stop (guidance first, then follow-ups), as the `abort` command's receipt gives them; the client restores them to its editor |
| `holdQueuedInput`    | `[id]` (a session queue id or a `held-N` id)                                                           | the held item `{id, mode, text, imageCount, source, held: true}`, or `null` when it is gone                                                                                                                          |
| `releaseQueuedInput` | `[id]` or `[id, text]` (≤ 64 000; blank removes it)                                                    | `{outcome: "queued"\|"sent"\|"removed"\|"missing"}`. A released message with no run to wait for is sent by the host, or held during compaction; the client never sends it                                            |
| `setQueuedInputMode` | `[id, "steer"\|"followUp"]`                                                                            | `true` when it moved (last among its new kind), `false` when it is gone                                                                                                                                              |
| `cycleModel`         | `[]` or `["forward"\|"backward"]` (forward by default)                                                 | `{model?: "provider/id", thinkingLevel}`: what the session has now, with a status notice saying what changed                                                                                                         |
| `setEntryLabel`      | `[entryId, label\|null]` (label 1 to 200 chars; `null` clears it)                                      | the id of the label entry appended to the session; an unknown `entryId` is `ok: false`                                                                                                                               |

### 5.4 `ui.response` answers

`response` is `{type: "extension_ui_response", id, ...}` with exactly one answer (`TerminalUiResponseSchema`):

| Answer                                  | For                                                                                                                                       |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `value: string`                         | `select` (one of `options`), `input`, `editor`, `trust` or `themeSelect` (a row value)                                                    |
| `value: rowId`, `key?: string`          | `page`                                                                                                                                    |
| `value: sessionPath`, `action?: string` | `pickSession`                                                                                                                             |
| `confirmed: boolean`                    | `confirm`                                                                                                                                 |
| `replies: Reply[]`                      | `ask`: one per question id, `{id, picks: optionId[], text?, auto?}` or `{id, cancelled: "declined"\|"aborted"\|"unavailable"\|"timeout"}` |
| `cancelled: true`                       | any dialog closed without an answer                                                                                                       |

When the client exits or its channel closes, the host resolves every open dialog as cancelled.

## 6. Errors

- **The host never drops a client frame silently.** A line that is not a valid frame is answered by the transport: `response{ok: false, error}` when it has a string `id`, else a `ui.request notify` with `notifyType: "error"`. The error is one line naming the first offending field (`Invalid "submit" frame: field "intent" …`), `Unknown frame type <type>`, or the RPC refusal of §5.2.
- **A failing request** answers `ok: false` with the first line of its error. A failure in a frame without an `id` becomes an error notice (`Terminal bridge error: …`).
- **The client never drops a host line silently.** An undecodable line becomes a notice naming the frame type (`event:message.delta`) and a `resync`.
- **Before the handshake** nothing is answered: an invalid first line fails the handshake (§3.1).

### 6.1 Fixtures

`crates/octocode-tui/fixtures/wire/` keeps the schemas and the Rust types in step. Two tests own it: `packages/coding-agent/test/rust-tui-wire-fixtures.test.ts` and `protocol::fixtures` (`crates/octocode-tui/src/protocol/fixtures.rs`).

| File                                                     | Written by                                                 | Checked by                                                                               |
| -------------------------------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `application.ndjson`, `ui-request.ndjson`, `host.ndjson` | the TS test, from the schemas and the real host code       | Rust: every line decodes to a known frame, and a response's `data` to its request's type |
| `client/frames.ndjson`                                   | the TS test: a sample of every client frame                | Rust: every line round-trips unchanged through the client types                          |
| `client/rust.ndjson`                                     | the Rust test: the frames the client types serialize       | TS: every line passes the client schemas                                                 |
| `sanitize/terminal-text.ndjson`                          | the TS test: the text sanitizer's answers                  | Rust: its sanitizer mirror agrees                                                        |
| `activity/terminal-rows.ndjson`                          | the TS test: `isTerminalActivityRow` answers               | Rust: `Activity::is_terminal_row` agrees                                                 |
| `input/key-corpus.ndjson`                                | the TS test: key streams and the sequences they split into | Rust: the input decoder replays them                                                     |

The TS test fails when a file it writes is missing or differs from what it would write; the Rust test fails when the folder is missing. `OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1` rewrites the files a test owns: run the TS test after a schema or host change, the Rust test after a client type change, then the other side's test.
