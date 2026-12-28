# Native tools

The agent's own tools: what each does, its key fields, when the model reaches for it and what gates it. Field names come from each tool's schema in `src/octocode/native/tools/` (and the modules those files import). MCP server tools (`mcp__<server>__<tool>`) are not native; see [MCP](mcp.md).

Give each native tool a `reason` in one sentence. It appears in permission dialogs and records the purpose of a job or child. For `archive`, explain why the history is needed. Some calls can derive a reason from individual queries. A missing required reason can fail argument validation.

```mermaid
flowchart LR
  A[Agent] --> W[Work on files and the machine]
  A --> K[Track and remember]
  A --> C[Coordinate]
  A --> U[Talk to the user]
  A --> I[Inspect and configure]
  A --> X[Extend]
  W --- bash
  W --- file
  W --- edit
  W --- codemode
  W --- web
  K --- backlog
  K --- backlogPlan
  K --- memory
  K --- archive
  K --- compact
  C --- agent
  C --- coordinate
  C --- sendMessage
  C --- notify
  U --- askUser
  U --- render
  I --- models
  I --- configuration
  X --- mcp
  X --- skill
```

## Overview

| Tool            | Category   | Does                                                                 | Exposure                                     |
| --------------- | ---------- | -------------------------------------------------------------------- | -------------------------------------------- |
| `bash`          | Work       | Runs shell commands; long ones become background jobs                | always declared                              |
| `edit`          | Work       | Exact replacements in existing files                                 | always declared                              |
| `file`          | Work       | Writes and deletes files; applies Codex patches                      | always declared                              |
| `web`           | Work       | Searches the web or fetches one public URL                           | deferred                                     |
| `codemode`      | Work       | Runs a JavaScript script that reads workspace files and calls tools  | deferred; main session, macOS and Linux      |
| `backlog`       | Track      | Reads, claims, notes and finishes the item being worked              | always declared (child: when handed an item) |
| `backlogPlan`   | Track      | Adds, edits, lists and counts items                                  | deferred; not declared in a child            |
| `memory`        | Remember   | Saves and recalls short notes                                        | deferred; on demand in a child               |
| `archive`       | Remember   | Reads earlier sessions, compaction summaries and diagnostics         | deferred, on demand                          |
| `compact`       | Remember   | Queues a context summary                                             | main session only                            |
| `agent`         | Coordinate | Delegates a task to a child or external runner                       | always declared                              |
| `coordinate`    | Coordinate | Lists teammates, reserves files and merges isolated work             | deferred                                     |
| `sendMessage`   | Coordinate | Sends steering, questions and reports to teammates                   | always declared                              |
| `notify`        | Coordinate | Wakes the session at a time or when an event holds                   | deferred                                     |
| `askUser`       | User       | Asks the user questions                                              | deferred                                     |
| `render`        | User       | Shows a status or table; asks a confirm or form                      | deferred, on demand; main session only       |
| `models`        | Inspect    | Lists enabled models, quota, health, spend and routes                | deferred, on demand                          |
| `configuration` | Inspect    | Reads or changes settings, tools, MCP servers and skills             | deferred, on demand; no child                |
| `mcp`           | Extend     | Inspects MCP and deferred native tools; manages servers              | built in                                     |
| `skill`         | Extend     | Loads skills                                                         | declared when skills are enabled             |

"Exposure" is how the tool reaches the model. With the default `mcpExposure: "usage"`, only the native core (`bash`, `file`, `edit`, `agent`, `backlog`, `sendMessage`, `mcp`) is always declared in full. The deferred tools (`archive`, `models`, `backlogPlan`, `configuration`, `memory`, `notify`, `codemode`, `askUser`, `compact`, `coordinate`, `render`, `skill`, `web`) show a thin declaration first; the full schema arrives when the tool is used. Compact declarations retain selected field guidance on scope, cost, batch writes and limits. Use `mcp` with `intent: "tools"` and the native tool name to inspect the full schema first. On a transport that can add tools after the cached prompt, `archive`, `models`, `configuration` and `render` are on demand instead: the prompt names them and the first call declares them. See [deferred and on-demand tools](#deferred-and-on-demand-tools).

Names that are no longer tools (`read`, `write` and others) are listed under [removed tools](#removed-tools).

In trusted terminal chat the provider may also see `suggest_next_steps`. It carries three optional drafts for the editor and has no executable handler. Use `/config auto-suggestions off` to omit it and disable the extra draft request. It never appears in headless requests.

## Tool selection and exposure

Each tool in the [overview](#overview) is active unless it says otherwise. `defaultTools` and `--tools` replace or modify the selection; `/settings enable|disable tool:<name>` or per-run `--enable`/`--disable` switch one ([configuration](configuration.md#changing-configuration)). Role profiles, plan mode and permissions can narrow it further. There is no `/tools` command.

### Rules that span tools

Tool descriptions own each tool's arguments. Rules that span tools:

| Rule                | Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Companion           | While `agent` is active, `notify` is registered and active whatever `--tools`, `--disable tool:notify` or `defaultTools` say, because delegation asks it for notices instead of polling. Only `--exclude-tools notify` or a tool policy removes it; to run without `notify`, leave out `agent` too. A lean child has no `notify`. Only native and base tools get companions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Operator exclusions | `--exclude-tools` and `--no-mcp` also bind every subagent of the run, over what a profile may not remove: a child of `--exclude-tools file` has no `file`. `--tools` stays the session's own allowlist; a child's selection comes from its profile                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `reason`            | Every native tool and the built-in `mcp` tool declares a required `reason` first, but a call never fails for a missing one: it is filled from a nested `reason`, else from the call's arguments (`file src/a.ts`), else the tool name, and marked derived so permission cards never show it empty. Octocode never adds or removes `reason` on an MCP tool's input                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Repeated text       | A reply that streams the same short sentence at least 16 times consecutively across at least 512 characters ends the run. A new prompt starts a fresh comparison.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Repeated calls      | The same tool, arguments and result (an error counts by call alone) in a row: a note on the 3rd, a stronger note asking the model to report it is blocked on the 5th and every 3rd after, and on the 8th the next identical call is refused and the run ends (a notice, a subagent's last error, or stderr and exit 1 when headless; `/permissions log` records the refusal). Changes to spend alone in a `models` listing do not reset the count. `reason` text is ignored; blocked, invalid and unknown calls count; a different counted call or a new prompt of the user's resets; a run a wake starts keeps a failing streak. An exempt call resets a successful streak but does not erase a failing one. `agent` counts only a delegation that fails, by task and profile, so re-spawning the same failing task ends the run like any loop; a resume or a delegation that succeeds is exempt. Exempt: `askUser`, `backlog`, `backlogPlan`, `coordinate`, nested calls, waiting commands (`sleep`, `wait`, `watch`, `tail -f`) |
| Result budget       | One assistant message's tool results share a text budget; see [compaction](how-it-works.md#context-window-and-compaction)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

### Deferred and on-demand tools

Native tools are not MCP servers: ACP client MCP configuration exposes server tools to the session, not native tools to remote callers. Octocode MCP is the default server; [MCP](mcp.md) shows how to enable or disable it and the other servers, [MCP reference](mcp-reference.md) covers exposure, presentation (`mcpPresentation`) and assignment. Only the native core (`bash`, `file`, `edit`, `agent`, `backlog`, `sendMessage`, `mcp`) is always declared in full; `mcp`, the tool that loads the rest, is always listed. By default (`mcpExposure: "usage"`) an MCP tool, `archive`, `models`, `backlogPlan`, `configuration`, `memory`, `notify`, `codemode`, `askUser`, `compact`, `coordinate`, `render`, `skill` and `web` are deferred, however often sessions use them: the model gets the tool's whole description, its field names and types (an MCP tool also those of its objects and lists), the few values a field allows, list bounds and required fields; the full schema arrives when the tool is used (a rejected call returns it, the `mcp` tool reads a deferred tool's text, without `server` for native tools, and supporting models get the full declaration added after the first call or read).

Where the model can add a tool after the cached prompt (Anthropic and OpenAI models that support it), some tools are on demand instead: every FreeLlama tool, the native `archive`, `models`, `configuration` and `render` (and `memory` in a subagent). The prompt lists each by name and a one-sentence trigger, and its first call or a read with the `mcp` tool declares it from the next request on, without touching the cached prompt; elsewhere they stay deferred.

Use across sessions (the tier snapshot, computed once a day) moves only the schema, never the listing: every tool stays listed by name and description. A tool at least 10% of its role's sessions use is declared thin from the start (on-demand tools within `mcpPromotedBytes` per role, default 8192 bytes), from `toolFullMinRate` (25%) with few refused calls in full, and one under `toolDemoteMaxRate` (2%) of 20 or more declaring sessions over 3 days is listed by name and description only until called. The role is the subagent profile once it has 20 declaring sessions, else subagent or main. Core tools are always in full. The list changes at a session's start and at a compaction, so a new install gets the same tool list as a warm one.

Where the model cannot change tools mid-conversation, a server that connects after the first request, or a tool the model turns on then, is callable at once and declared at the next compaction, so its arrival does not rewrite the cached prompt. Every other native tool is always declared in full. Server descriptions, schemas and instructions are never rewritten.

See and pin each tool's state on the Tools panel of the web Settings page (a session's page shows what that session declared), on the terminal's `/mcp` → server → **Tools** page, or in configuration ([tool exposure](configuration.md#tool-exposure), [exposure](mcp-reference.md#exposure-and-results)).

### Removed tools

These names are not registered; drop them from `--tools`, `defaultTools` and hook matchers:

| Removed                      | Use instead                                                                               |
| ---------------------------- | ----------------------------------------------------------------------------------------- |
| `read`, `ls`, `find`, `grep` | Octocode MCP local tools, or `bash` when the server is off                                |
| `write`                      | `file`                                                                                    |
| `powershell`                 | `bash` with `type: "powershell"`                                                          |
| `externalAgent`              | `agent` with `runner` (vendor CLI task); `sendMessage` (an Octocode peer)                 |
| `agentModels`                | `models`                                                                                  |
| `debug`                      | the `octocode-debugging` skill                                                            |
| `browser`                    | the browser MCP server ([below](browser-and-desktop.md#browser))                          |
| `ollama`                     | an Ollama endpoint in `models.json` ([models](models.md#configure-a-compatible-endpoint)) |

Removed spellings: the Claude-style tool-name aliases of `bash`; `notify` `delay`, `seconds`, `interval` and `filter.name` (use `after`, `every` and `filter`, as in [notify](#notify)); the `skill` field `name` (use `names`). Old sessions and exports still show calls of removed names. Sessions started without native features have `bash` as their only built-in tool.

## How calls are gated

Every call passes [permissions](permissions.md) first. The class a tool falls in decides what each mode does.

| Class                | Tools                                | Asks in `manual` / `workspace` / `full`                            |
| -------------------- | ------------------------------------ | ------------------------------------------------------------------ |
| `shell`              | `bash`                               | asks / allows / allows (destructive commands ask outside `full`)   |
| `file.workspace`     | `file`, `edit` inside the repository | asks / allows / allows                                             |
| `file.outside`       | `file`, `edit` outside the workspace | asks / asks / allows                                               |
| `web`, `net.private` | `web` fetch (search is not gated)    | `web`: asks / allows / allows; `net.private`: asks / asks / allows |
| `mcp.*`              | MCP tools                            | see [MCP tools](permissions.md#mcp-tools)                          |
| `agent.spawn`        | `agent`                              | asks / allows / allows                                             |

The table is the mode table in [permissions](permissions.md#modes). Invariants refuse in every mode: cloud metadata addresses, Octocode's state folder, another agent's reserved paths, read-only roles. `backlog`, `compact`, `render`, `askUser`, `skill`, `models` and `archive` change nothing outside Octocode's own state and have no class of their own.

## Planning mode

Planning is a constraint over `manual`, `workspace` and `full` alike ([permissions](permissions.md#plan-mode)). `/permissions plan [off]`, `/plan` and `octocode --plan` control one state; the RPC `plan` operation exposes the same controls. Model text cannot leave planning.

```mermaid
stateDiagram-v2
  [*] --> Normal
  Normal --> Planning: /plan, /permissions plan, --plan
  Planning --> Normal: /plan --off, /plan --approve rev
  note right of Planning: host stops turn, shell, jobs, children, external prompts and hooks first; a failed stop keeps the old state
```

| Planning        | Behavior                                                                                                                                                                                                                                                                                                                                                   |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Allowed         | Octocode local research, `web`, `archive`, `memory` reads (`search`, `get`, `list`), `askUser`, `skill`, `mcp` `list`/`tools`/`read`/`resources`/`restart` (not `stop`), foreground shell commands made only of read-only programs (`ls`, `cat`, `rg`, `git log`, `git diff`, `git status`...) that the quick scan and the bash parse both judge read-only |
| Blocked         | A heredoc, `$((…))`, `[[ ]]`, a reader given `$X` or a glob before `--`; redirects, `git branch -D`, installs, builds, test runners, interpreters, background jobs; file changes; debugger and browser operations; delegation and messages; unknown or external MCP tools even when annotated read-only                                                    |
| Hooks, children | Executable compatibility hooks pause; children and external agents are stopped on entry and cannot be launched                                                                                                                                                                                                                                             |
| Revisions       | Stored on the session branch; resume and tree navigation restore them; after compaction the current revision (clipped to 8,000 characters) returns as a hidden follow-up; approval checks the current revision                                                                                                                                             |

This is a host execution policy, not an OS sandbox.

## bash

Runs a command in the configured shell. Builds, tests, git and platform CLIs go here.

| Field             | Meaning                                                                                                                            |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `command`         | The command (required), in the selected syntax                                                                                     |
| `type`            | `bash` or `powershell`; default the configured shell. Only selects the shell                                                       |
| `timeout`         | Seconds before the command stops (max 3600). A foreground call with it waits at most 600 s, then backgrounds. Unset: never stopped |
| `maxOutputTokens` | Result budget; the full output is saved to a file                                                                                  |
| `background`      | `true`: return at once with a job id, `pid` and log path                                                                           |
| `fresh`           | Background: start anew although an identical job runs (otherwise the call joins it)                                                |
| `wake`            | Background: `false` notes a success quietly; a failure still wakes the model                                                       |
| `item`            | Background: the ongoing backlog item (`B<n>`) the job serves; defaults to the session's only ongoing item                          |
| `verify`          | Records a verification receipt for the current edits; later edits make it stale                                                    |
| `sandbox`         | `false`: run outside the [shell sandbox](sandbox.md) after it refused; asks the user                                               |

**When the agent uses it:** to build, test, run git, inspect the machine, or start a server. It reads saved output by line ranges instead of rerunning a command. It edits source with `edit` or `file`, not `sed -i`.

**Gates:** the `shell` class. The shell sandbox, when on, wraps commands; `sandbox: false` is refused when `sandbox.allowUnsandboxed` is false. Writes into reserved paths, Octocode's state folder and `MEMORY.md` files are refused. Provider keys are not passed to the shell unless `bash.inheritProviderKeys` is set. Writing a file by shell makes older `verify` receipts stale.

```json
{ "command": "yarn run check", "background": true, "item": "B12", "reason": "Run the full check" }
```

### Foreground, background and jobs

A foreground command moves to the background as a job after `bashBackgroundAfterSeconds` (default 90), or after `bash.longCommandAfterSeconds` (default 30) for builds, tests and servers. A message waiting for the model can also end a wait; the result then arrives later as a message. `/jobs` lists jobs and `/jobs kill <id>` stops one.

Recognised out of the box: test runners (`vitest`, `jest`, `pytest`, `cargo test`, `go test`), `yarn`/`npm`/`pnpm` `test`, `check`, `build`, `dev`, `serve` and `start`, `tsc -b`, and commands that follow a stream (`tail -f`).

| Setting                        | Default | Effect                                                                                                                                                   |
| ------------------------------ | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bash.longCommandAfterSeconds` | `30`    | Seconds a recognised long command runs in the foreground before it moves; used only when shorter than `bashBackgroundAfterSeconds`                       |
| `bash.longCommandPatterns`     | `[]`    | Regular expressions for more long commands, added to the built-in ones. A pattern matches where a command starts (the line, or after `;`, `&`, `         | `, `(`, `VAR=value`) and must end at a space or the end of a part; an invalid pattern is ignored |
| `bash.deliberateMaxSeconds`    | `600`   | The longest a call that names its own `timeout` holds the turn before its command moves to the background; the command is still stopped at its `timeout` |

```json
{ "bash": { "longCommandPatterns": ["bazel\\s+(?:test|build)", "make\\s+(?:test|check)"] } }
```

A command the shell runs under another name (a wrapper script) is not recognised and keeps the `bashBackgroundAfterSeconds` threshold. Hints for GNU tools missing on macOS (`timeout`, `sed -i`) are shown only on macOS.

```mermaid
flowchart TD
  C[Foreground command] -->|90 s, or 1 s after a queued user message| B[Moves to background as a job]
  C -->|known long command: build, test run, server, tail -f; bash.longCommandAfterSeconds, default 30| B30[Moves after that]
  C -->|own timeout at or below threshold| K[Stopped: SIGTERM then SIGKILL]
  C -->|own timeout past threshold, 1 h max| B10[Moves at threshold; the job is stopped at the timeout]
  C -->|no timeout and the move is off: 15 min| B
  B --> J[Job log; stop with /jobs kill id]
```

| Setting                                                                 | Detail                                                                                                                                                                                                                      |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bashBackgroundAfterSeconds` / `OCTOCODE_BASH_BACKGROUND_AFTER_SECONDS` | The 90-second move; `0` turns it off                                                                                                                                                                                        |
| Queued user message                                                     | Moves a running foreground command after its first second so the agent can answer; hidden notices and quiet team mail (`delivery: next`, broadcasts, replies) wait for the next step                                        |
| `sleep` start, user abort                                               | Stopped, not moved                                                                                                                                                                                                          |
| Headless run                                                            | Stops its jobs when the run ends                                                                                                                                                                                            |
| Bash command prefix setting                                             | Applies only to Bash                                                                                                                                                                                                        |
| Result                                                                  | Starts with a header `[exit 0 · 4.2s]` (`312 lines · 18 KB` follow only when the output was cut or saved to a file); a non-zero exit is still an error result; `!<command>` (or RPC `bash`) gives the model the same result |
| `wake: false` (background)                                              | A success is recorded as a header-only note (exit, time, log path) and starts no turn; a failure or a stop wakes as usual. Default: every exit sends its output tail and wakes                                              |
| `verify: true`                                                          | Records a verification receipt tied to the current edits; a later edit makes it stale; a zero exit proves only that the command succeeded                                                                                   |

A background `bash` job started without `item` links to this session's only ongoing item; with none or several it stays unlinked. A background start can join an existing job in this session or another on this host. The workspace, folder, command, shell, command prefix and execution settings must match. The reply identifies the joined job and its log. Use `wake: false` to suppress a wake on success. A failure still wakes the session, and another join cannot silence a wake already requested. A finished job is never joined, nor is a foreground call or a start with `verify`; `fresh: true` starts another run and leaves the existing job running. Jobs are recorded as rows of the database (`jobs`) that `/jobs` and the work graph read; only the private owner record of a job ever signals its process, so a row never lets another session stop it. The commands a call runs carry `OCTOCODE_AGENT_NAME` (also the session's lease id in the team's path-lease table), `OCTOCODE_ITEM` and, in the background, `OCTOCODE_JOB_ID`: the full-run lock records them, and a run that waits for it is told who holds it. `/jobs` names the item each job serves and the lock it holds.

The tool description ends with a ten-line CLI guide. Its first line names the host: OS and architecture, which of `git`, `rg`, `fd`, `jq`, `ast-grep`, `yq`, `gh`, `python3`, `lsof` are on the shell's PATH (Octocode's own `bin` included) and whether `gh` is logged in (read from `GH_TOKEN`, `GITHUB_TOKEN` or gh's `hosts.yml`, never over the network); the second gives platform flag notes. The probe only stats files and runs when the tool registers, so the description stays stable for the session and its prompt cache.

### Long calls become jobs

No tool call holds the turn for long. A call gets 15 seconds (`bash` has its own thresholds: `bashBackgroundAfterSeconds`, default 90, or `bash.longCommandAfterSeconds`, default 30, for builds, tests and servers). When it ends within that time it returns its normal result; when it does not, it returns at once with a job id (`task-1`, `task-2`, …) while the work keeps running, and the result arrives later as a message.

```mermaid
flowchart TD
  C[Tool call] -->|ends within 15 s| R[Its own result]
  C -->|still running at 15 s| J[Reply: task-N, the work goes on]
  J --> D[Result or failure arrives as a message to the session that started it]
  J -->|footer row: cancel| S[Stopped: recorded, starts no turn]
```

| Call                                                   | Past 15 s                                                                                                                       |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| MCP tools (`mcp__<server>__<tool>`), `web`, `models`   | `task-N`; the message carries the tool's answer or its error                                                                    |
| `agent` task in the foreground (a vendor runner's too) | The child's id; it is now a background child, so its report arrives as for `background: true`, and `/agents kill <id>` stops it |
| `bash`                                                 | Its own move to a [background job](#foreground-background-and-jobs) (`bash-N`)                                                  |

- The result goes only to the session that started the call. A subagent's own calls always wait, since nothing would read a report after its answer.
- Esc ends a call that still waits. After the hand-over the job is stopped from its footer row (the cancel button) or `/agents kill`; a stop is recorded without starting a turn, and so is the end of the session.
- A call without a session to report to (a command run outside one) waits for its work.
- The 15 seconds are fixed; no setting changes them. Do not poll a `task-N`: its end is the notice.

A few tools stay exclusive on purpose: `file` and `edit` (a read after a change in the same message must see it; they also run one at a time with each other), `bash` commands that change files, and `backlog` writes (two writes would race on one store).

## edit

Replaces exact text in existing files. It shares `file`'s engine: the same read guard, gates, review dialog, checkpoints and [mutation guarantees](#file-mutation-guarantees).

| Field      | Meaning                                                                                                                    |
| ---------- | -------------------------------------------------------------------------------------------------------------------------- |
| `mainGoal` | Optional. The user's larger goal the change serves; kept in the [file change history](#file-change-history)                |
| `queries`  | List of files to change. Each has `path`, `edits`, optional `reason`                                                       |
| `edits`    | List of `{ oldText, newText }`, matched against the file before the call; optional `replaceAll`, `line` and `sourceSha256` |

A call may also be one file itself (`{ path, edits }`); it is wrapped into `queries`. `oldText` must be unique in the file unless `replaceAll` is set. `line` plus `sourceSha256` anchors an edit to a line of a file the agent read completely; stale or partial identity is refused. Use `replaceAll` without a line or digest. Its replacement count includes every matched occurrence. The result ends with the new `sourceSha256`.

**When the agent uses it:** every change to part of an existing file. It first finds where the change goes (the symbol, its definition and callers, through search or LSP tools) and reads the deciding lines, then anchors each replacement with a unique `oldText` or a `line` and `sourceSha256`. A batch of changes is one call.

**Gates:** as `file`. Hooks see each query as Claude `Edit` or `MultiEdit`; a `file` matcher also matches `edit` calls.

```json
{
	"queries": [{ "path": "src/a.ts", "edits": [{ "oldText": "let x = 1", "newText": "let x = 2" }] }],
	"reason": "Change the default",
	"mainGoal": "Make the default configurable"
}
```

## file

Creates, replaces and deletes whole files, or applies a Codex patch. Exact replacements go through [`edit`](#edit). There is no read operation: reads go through `bash` or the Octocode MCP read tools.

| Field      | Meaning                                                                                                     |
| ---------- | ----------------------------------------------------------------------------------------------------------- |
| `mainGoal` | Optional. The user's larger goal the change serves; kept in the [file change history](#file-change-history) |
| `queries`  | List of changes. Each has `type`, `path`, optional `reason`, and the operands for its type                  |
| `patch`    | One Codex `apply_patch` text, instead of `queries`                                                          |

A change has `type` `write` or `delete`:

| Type     | Operands                                                                            |
| -------- | ----------------------------------------------------------------------------------- |
| `write`  | `content` (the whole file), or `fromAttachment` (a SHA-256 from received team mail) |
| `delete` | none; `/rewind` restores it                                                         |

A call may also be one change itself (`{ type, path, content }`); it is wrapped into `queries`. A query with `type: "edit"` is refused with the equivalent `edit` call.

A delete takes only the path and a reason alongside `type`. Conflicting edit operands stop the call before the file is touched. This applies to both a single change and a `queries` entry. Keep change fields inside each entry. Do not combine a flat change with `queries` or `patch`. Use the [edit tool](#edit) for replacements.

**When the agent uses it:** new files, whole-file rewrites, deletions and multi-file patches. A batch of changes is one call.

**Gates:** `file.workspace` and `file.outside`. In `manual` the review dialog is the ask: each change can be accepted, rejected with a note, or accepted for the session. A file that changed on disk after it was read is refused. Reserved paths, protected files and Octocode's state folder are refused. Output-cut placeholders (such as `... N lines elided`) are refused in new text. `file` runs alone in its message so a later read sees the change. Checkpoints back `/rewind`. See [mutation guarantees](#file-mutation-guarantees).

```json
{
	"queries": [{ "type": "write", "path": "src/b.ts", "content": "export const x = 2;\n" }],
	"reason": "Add the module",
	"mainGoal": "Split the config loader out"
}
```

### Reading before editing

`file` refuses to overwrite an existing file the model has not read completely, and a file changed since its read must be read again. A delete needs no read when a checkpoint holds the file for `/rewind`. `edit` needs no complete read: each `oldText` proves the text it replaces.

Follow a reader's returned continuation to collect the remaining pages. Pages count toward the same complete read while the file stays unchanged. A changed file or expired continuation needs a fresh read.

A second whole read of a file that has not changed since the model's last whole read of it, while that result is still in the context, gets a one-line note instead of the text: it points at the earlier result and asks for the lines or the symbol needed. Repeating the read prints the file. A changed file (another SHA-256 for a reader, another size or modification time for `bash`), an earlier result cleared or compacted away, a range, a cut result or a command that prints anything besides the one file always gets the text. A reader call with the same arguments and the same text gets the read dedupe's note instead.

| Read                                               | Counts as a complete read                                                                                                                                                                                                                                                                                              |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Octocode MCP local source read                     | A successful, untransformed, numbered read (separate line windows included) while the file stays unchanged during retrieval. Filtered, minified, byte-window, failed or truncated results do not count; fetch the original ranges first                                                                                |
| `bash` (when the Octocode server is off or failed) | Exactly one literal command that prints the file: `cat FILE...`, `head [-n N] FILE`, `tail -n +N FILE`, `sed -n 'A,Bp' FILE`. A pipe, redirect, list, substitution, glob, variable, background job or failed call counts for nothing; a cut result is a partial read (an edit may follow, a full write needs the rest) |

A complete read appends the whole-source SHA-256; an edit may anchor on a line with `edits: [{ line, sourceSha256, oldText, newText }]`, and stale or partial identity is refused. After an edit or write of a completely read file, the result line ends with the new `sourceSha256`, so the next anchored edit needs no new read. The digest from the read also stays valid across the agent's own later edits: the line moves with lines added or removed above it, and a line those edits replaced, or any change made outside the agent, needs a new read. The guard remembers reads for the live session only: read again after resume or compaction. Relative and absolute paths count alike. Image decoding is not part of source reads; attach the image or use an image-capable MCP tool.

### File change history

`edit` and `file` calls can include `mainGoal`, the user's larger goal, beside `reason`. It is optional metadata kept with the file change history.

Every file a call changed is recorded for a day with who changed it (the agent's name), when, the tool, the call's `reason` (or the query's own), `mainGoal`, the backlog item the agent held, the session and the lines added and removed. The record is shared by every agent of the workspace, so it is also how `coordinate changes` knows who wrote a file. It is shown in two places:

- **Reading a file.** When a read shows a file that has recorded changes, one line follows the result with up to the three newest: `[src/a.ts changed: 2m ago swift-orca "cap the retry"; 1h ago calm-owl "rename helper"]`.
- **Change notices.** When a file you hold changes under you, the notice quotes the writer's reason: `src/a.ts (B12) by swift-orca ("cap the retry")`. A change nobody recorded (an editor, git, another process) still reads "by the user or another process".

A change made by a shell command is recorded with the agent and time, without a reason.

### File mutation guarantees

`edit` replacements and `file` writes, deletes and patches check the current content under a cross-process filesystem lock (symlink aliases resolved) and replace files atomically (temporary file and rename).

| Guarantee    | Detail                                                                                                                                                                                                                                                          |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Read first   | Overwriting an existing file needs a complete read; a file changed on disk since needs a new read; a new path needs none. A file the agent wrote through `bash` still needs a read: a shell write does not count as one. A patch keeps a file's byte-order mark |
| Edits        | Each `oldText` is re-validated and applies when it still matches exactly once: exact LF-normalized match, then a whitespace/punctuation fallback; after an outside change the exact anchor must stay unique                                                     |
| Checkpoints  | Journals reject malformed paths and digests when loaded; if another writer takes a path during `/rewind`, the displaced copy is preserved and `/rewind` names its recovery path                                                                                 |
| Batches      | Each outcome is reported; earlier successes are not rolled back                                                                                                                                                                                                 |
| Approval     | A change you approved is refused if its path resolves somewhere else by the time it is written (a folder on the way became a link): `File target identity changed after approval; no changes applied`                                                           |
| Not excluded | Atomic replacement prevents torn files but not unrelated editors, shell commands or processes that ignore the lock                                                                                                                                              |

Reservations, concurrent-edit notices and shell write checks: [path reservations](subagents.md#path-reservations).

File edit and write previews bound the search for a minimal line diff. A large rewrite can show a wider replacement hunk with its shared leading and trailing lines retained. Long lines keep line colouring when detailed word emphasis would delay rendering.

#### Canonical patch mode

`file` takes either native `queries` or a Codex `patch` string, never both (a patch call may include `reasoning`).

| Topic       | Behavior                                                                                                                                                                                                                                             |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Operations  | Add, Delete, Update, Move, context chunks and EOF markers                                                                                                                                                                                            |
| Preparation | Every operation is prepared before the first mutation; an invalid later operation, duplicate source path or failed guard prevents the whole commit                                                                                                   |
| Execution   | Cancellation or the first failure stops later operations; earlier changes stay recorded for `/rewind`; a move writes its destination before removing its source, with guards and checkpoints for both. Native query batches continue after a failure |
| Matching    | Update matching and line endings follow the Codex transformer; read coverage, stale-content checks, permissions and reservations still apply; a patch update does not turn a partial read into whole-file coverage                                   |
| Unsupported | Path forms Octocode would normalize differently, remote environment routing ([hook patch compatibility](hooks.md#codex-file-patch-preview))                                                                                                          |

## web

Searches the web or fetches one public HTTP(S) page. Text, formatted JSON, PNG/JPEG/GIF/WebP images and SVG come back; JavaScript stays off.

| Field        | Meaning                                                                                     |
| ------------ | ------------------------------------------------------------------------------------------- |
| `query`      | Search text                                                                                 |
| `url`        | Page to read. Give exactly one of `url` or `query`                                          |
| `maxResults` | Search results (default 8, max 20)                                                          |
| `maxChars`   | Fetch preview size (1,000 to the cap); longer text is saved to a file to read by line range |

`web({ query })` or `web({ url })` (declared for every agent, the `lean` role included) does public search and retrieval. Search providers share a 30-second deadline across the fallback chain; failures name the providers tried and cancellation stops the chain. A single unambiguous `site:` restriction is checked against result URLs and out-of-scope results trigger fallback; ambiguous Boolean queries remain provider interpreted. Fetch warnings come from transport metadata, so page text that resembles an error stays ordinary content.

Answers are cached for up to 15 minutes (a page honors `Cache-Control` and revalidates with `ETag`/`Last-Modified`). Browsing is a different route: see [browser and desktop](browser-and-desktop.md).

**When the agent uses it:** for current facts and documentation outside the repository. GitHub and package source go to the Octocode MCP tools first.

**Gates:** a fetch is the `web` class, allowed per host for the session. A private or local address is `net.private` and asks in `workspace` too. Cloud metadata addresses are refused in every mode. Page text is untrusted: control and bidi characters become visible escapes. A cross-host redirect returns the next URL instead of following it.

```json
{ "url": "https://nodejs.org/api/fs.html", "maxChars": 12000, "reason": "Check fs.cp options" }
```

## codemode

Runs one JavaScript script that reads workspace files and calls other tools, then returns what it printed and returned. Use it where `node -e`, `python3 -c`, a heredoc or `jq` would compute over files, or where several tool calls and filtering would otherwise take one turn each. For one read, search or edit, call that tool directly. It is offered in the main session on macOS, and on Linux with bubblewrap installed: where the [sandbox](sandbox.md) runs.

| Field        | Meaning                                                                    |
| ------------ | -------------------------------------------------------------------------- |
| `code`       | The body of an async function: `await` and `return` work                   |
| `input`      | JSON available to the script as `input`                                     |
| `use`        | Names of saved blocks. Each is loaded once.                                |
| `save_as`    | Save the script under a camelCase name of up to 40 characters.              |
| `description` | What the saved block does                                                 |
| `timeout_ms` | Deadline for the whole script, 100 to 300,000 milliseconds; default 30,000 |

Choose a JavaScript identifier distinct from reserved words and script globals such as `fs` and `tools`. A saved block can be called with `await name(input)`. Check the save result before depending on the block in another call.

| In the script                        | Does                                                                                                                                                                                  |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `fs.read(path)`, `fs.readJson(path)` | Reads a workspace file as text or JSON, up to 16 MiB                                                                                                                                  |
| `fs.list(dir)`, `fs.exists(path)`    | Lists a workspace folder (`{ name, type }`, sorted); says whether a path exists                                                                                                       |
| `tools.<name>(args)`                 | Calls a tool the session can call; resolves to its structured result (`bash`: `{ output, exit_code, … }`, also for a non-zero exit) or its text, and rejects with its error otherwise |
| `ALL_TOOLS`                          | The names in `tools`                                                                                                                                                                  |
| `print(...)`, `console.log(...)`     | Adds a line to the result; values other than strings are shown as JSON                                                                                                                |

There is nothing else: no `require`, `process`, `fetch`, timers, modules or file writes. A script changes files or reaches the network only through a tool it calls. It cannot call `agent`, `sendMessage`, `coordinate`, `askUser`, `render`, `notify` or `compact`: those act on the conversation and other agents, and a script makes many calls without a turn between them.

**Gates:** the `codemode` call asks nothing itself. Each `tools.<name>` call is checked as a direct call of that tool: its [permission](permissions.md) mode, rules and hooks apply, and a refused call rejects inside the script. `fs` reads are limited to the workspace (after symlinks are followed), never reach credential files, and follow your `Read` rules: a rule that denies or asks refuses the read, so read such a file with a tool, which asks.

**Limits:** a script that runs past its deadline or allocates more than its 64 MiB heap stops with an error, which it cannot catch. The deadline covers the nested calls a script waits on. A script makes at most 1,000 calls and keeps at most 2,000,000 characters of output; the model reads up to 30,000 characters of the result, its start and its end, and a longer result is saved whole to a file the result names. Text a nested call brought in from outside the workspace (a web page, an MCP server, a network command) reaches the model inside the same untrusted-text fence as that call's own result.

**How it is isolated:** scripts run in QuickJS compiled to WebAssembly, in a separate process that the command sandbox starts whatever `sandbox.mode` says. That process holds none of Octocode's environment, writes nothing, and cannot read your home folder or the workspace: its `fs` calls are answered by Octocode after the checks above. Where the sandbox cannot start, the call fails without running the script. Each script gets a fresh engine; the process is kept between scripts of a session.

```json
{
	"code": "const pkg = await fs.readJson(\"package.json\");\nconst r = await tools.bash({ command: \"git log --oneline -5\" });\nprint(Object.keys(pkg.dependencies ?? {}).length, \"dependencies\");\nreturn r.output.trim().split(\"\\n\").length;",
	"reason": "Count dependencies and recent commits"
}
```

## mcp

The built-in tool for MCP and deferred native tools. It does not call server tools; those are declared as `mcp__<server>__<tool>`.

Use `tool` only with `intent: "tools"` and `uri` only with `intent: "read"`. Omit an optional name instead of sending a blank string. If a server changes its instructions, a single-tool lookup includes the current instructions unless the system prompt already contains them. Cancellation during connection setup stops dispatch before execution.

| Field    | Meaning                                                                                                                          |
| -------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `intent` | `list` (servers, status, errors), `tools` (tools of a server, or one tool's full schema), `resources`, `read`, `restart`, `stop` |
| `server` | Required for server operations. Omit for `list` or native tool discovery                                                         |
| `tool`   | `tools`: the tool name to get its schema                                                                                         |
| `uri`    | `read`: resource URI                                                                                                             |

**When the agent uses it:** to read a deferred tool's schema before calling it, to see why a server is down, or to restart one. A subagent manages its own session's servers.

**Gates:** MCP tool calls follow the [MCP rules](permissions.md#mcp-tools). See [MCP](mcp.md) and the [MCP reference](mcp-reference.md).

```json
{ "intent": "tools", "tool": "backlogPlan", "reason": "Read the schema" }
```

### How arguments reach a server

The `mcp` tool lets the model, and each subagent for its own session, inspect tool schemas, read server resources, and list, restart or stop servers. MCP arguments are validated as sent and reach the server unchanged, except a top-level text `reason` (the field native tools require) that the server's schema neither declares nor accepts: it is dropped before validation. Arguments the schema does not allow fail locally without a call.

## backlog

Works the item the session holds. States are `backlog` (proposed), `todo` (accepted), `ongoing` (claimed), `done` and `closed`. Others' live claims take notes only unless delegated. Items are never deleted.

| Field         | Meaning                                                                                                                |
| ------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `op`          | `get`, `claim`, `note`, `step`, `done`, `close`                                                                        |
| `id`          | `B12`; `get` takes several; `step` takes `T12`                                                                         |
| `note`        | `note`: progress; `step`: evidence                                                                                     |
| `why`, `goal` | `claim`: when the item has none yet                                                                                    |
| `completion`  | `done`: `{ summary, verification }` (both required), optional `files`, `lesson`, `replaces`, `operationKey`, `receipt` |
| `close`       | `close`: `{ kind, text }`; `kind` is `obsolete`, `duplicate` or `wont_do`; `of` names the original for a duplicate     |
| `version`     | Refused if the item changed since it was read                                                                          |
| `items`       | Write batches only. Use `id` for `get`                                                                                             |

**When the agent uses it:** an item only for work that outlives the session, is delegated or the user asks for; small finished work that needs a record takes one `backlogPlan` `add` with its `completion`, and no claim. A subagent notes progress and step results only on its assigned item; its coordinator marks it done.

Turning the tool off also drops the delegation rules that plan on items and the start-up digest.

**Gates:** `done` first runs Octocode's own check (it refuses while this session still holds a reservation, a running child, an isolated worktree or a job for the item) and then the `TaskCompleted` [hooks](hook-events.md). Writes run one at a time; `get` runs beside other reads. State changes add a dim line to the transcript. See [the `done` check](backlog-and-archive.md#the-done-check-and-the-state-change-line).

```json
{
	"op": "done",
	"id": "B12",
	"completion": { "summary": "Added tools.md", "verification": "passed: yarn run check" },
	"reason": "Finish"
}
```

## backlogPlan

If cancellation interrupts completion after items have been created, check the returned item references before retrying. Already created items remain on the board. Later completions stop when the batch is cancelled.

Planning and triage. `backlog` does the work; this tool adds, edits and finds items.

| Field   | Meaning                                                                                                   |
| ------- | --------------------------------------------------------------------------------------------------------- |
| `op`    | `add` (propose), `edit` (change fields), `list` (follow `Next`), `stat` (counts by state, priority, type) |
| `items` | `add`/`edit`: one entry per item; a refused entry does not stop the rest                                  |

An entry takes `title`, `goal` (checkable Definition of Done; `add` needs it), `why` (`add` needs it), `type` (`epic`, `feature`, `bug`, `research`), `parentId`, `dependsOn`, `paths`, `evidence`, `plan`, `priority` (`p0` to `p3`), `tags`, `from`, `links`, `state` (`backlog`, `todo`, `ongoing`) and `note`. `edit` adds `id` and `version`. `list` and `stat` filter by `states`, `query`, `ids`, `inTitle`, `ofType`, `underEpic`, `dependingOn`, `touchingPaths`, `priorityAtLeast`, `anyTag`, `derivedFrom`, `blocked`, `since`, `sort`, `limit` and `offset`.

**When the agent uses it:** to file follow-ups and failures, to groom, or to find items. It does not finish an item (`backlog` `done`) or close one (`backlog` `close`). A subagent does not declare it unless it is a read-only role that lists items; children report follow-ups and the coordinator files them.

**Gates:** the store's checks on every entry. Writes run alone.

```json
{
	"op": "add",
	"items": [{ "title": "Fix search", "goal": "Search returns exact hits", "why": "Users miss results" }],
	"reason": "File the bug"
}
```

## memory

Short notes the model keeps: this session only, or for later sessions. See [memory](memory.md).

| Field             | Meaning                                                                                                         |
| ----------------- | --------------------------------------------------------------------------------------------------------------- |
| `op`              | `search`, `get`, `list`, `set`, `delete`. A subagent has only the first three                                   |
| `scope`           | `session`, `workspace`, `project`, `global`; `search` and `list` also take `all`. `set` defaults to `workspace` |
| `id`              | `get`, `delete`, and `set` to update                                                                            |
| `query`           | `search`: case-insensitive regex (up to 200 characters)                                                         |
| `keywords`        | `search`: topic, by words and meaning; `set`: retrieval terms                                                   |
| `title`           | `set`: one-line rule and why. A new note needs it                                                               |
| `body`            | `set`: short text                                                                                               |
| `kind`            | `preference`, `fact` (default), `decision`, `gotcha`, `procedure`, `reference`; a read keeps only that kind     |
| `pinned`          | `set`: listed first; a read with `true` keeps only pinned notes                                                 |
| `sources`         | `set`: up to 8 anchors                                                                                          |
| `limit`, `cursor` | Paging (1–50, default 10)                                                                                       |
| `items`           | `set`/`delete`: batch entries                                                                                   |

`search` also takes `paths`: files, folders or URLs, whose notes come first.

Use the ID returned by `set` to delete a note, including in session scope. A title alone cannot identify a deletion. In a batch, supply an ID for each delete. Subagents can read notes and report corrections to the coordinator.

**When the agent uses it:** before planning, research or deciding something again, and to save a lasting rule. A session-scope note survives compaction.

**Gates:** a near-duplicate in the same scope is refused; update it. Global or pinned changes ask the user first. Secrets are refused. Reads run together; writes run one at a time. In a subagent memory is read-only: it reports what is worth remembering.

```json
{ "op": "search", "keywords": "release process", "reason": "Recall the release steps" }
```

## archive

Reads earlier sessions, compaction summaries and diagnostics. Memories have their own tool.

| Field                | Meaning                                                                               |
| -------------------- | ------------------------------------------------------------------------------------- |
| `op`                 | `list` (newest), `search`, `get` (full record by `id`)                                |
| `source`             | `all` (default), `sessions`, `compactions`, `agents`, `events`, `profile`, `terminal` |
| `id`                 | Reference from `list` or `search`; a hit's anchor is a `get` id                       |
| `keywords`, `query`  | Rank by topic; case-insensitive regex (for errors: tool name or text)                 |
| `sessionId`          | A session id; `current` for history; `profile` defaults to the current session        |
| `agentId`, `request` | `profile`: list an agent's requests, then select one request's layers                 |
| `eventType`, `until` | `events`: a transition, through an ISO time                                           |
| `limit`, `cursor`    | Up to 50 per source. Continue with the returned cursor.                                                |

`file` (with `line`), `since` and `errors: true` (tool errors grouped by tool, model and day) are history filters. A subagent's schema has no `errors` and no event fields, and has `file`, `line` and `since`.

Profile data is also read by people with `octocode profile`. `agentId` lists a request list; `agentId` with `request` shows one request's tool and system token estimates and its cache reads and writes; request rows also show later compactions and the share of recorded MCP results with a local validation error. `source: "terminal"` returns the same diagnostics as `/debug terminal` (frames, output queue, stalls, wheel and pointer tracking, CPU, GC, event-loop delay), so the agent can check a laggy interface itself; its counters start at the first read. Lifecycle events and error searches stay coordinator-only. See [where a turn's time goes](monitoring.md#where-a-turns-time-goes).

**When the agent uses it:** to recover what an earlier session decided, to read a compaction summary, or to profile context size, cache use and latency. Only the coordinator reads `events` and errors.

**Gates:** read-only. Relative file paths start in the session's archive folder; absolute paths must be readable history.

```json
{ "op": "search", "source": "compactions", "keywords": "migration", "reason": "Find the earlier plan" }
```

## compact

A failed compaction ends that request. Later manual compactions run independently, including after an automatic item summary failed.

Queues a context summary that runs when the current reply ends. The task resumes from the summary, so the agent ends its reply right after the call.

| Field   | Meaning                                                                |
| ------- | ---------------------------------------------------------------------- |
| `focus` | What the summary should keep: next step, open questions, files in work |

**When the agent uses it:** at a task or item boundary to summarize older turns, or once a context notice says automatic compaction is near; users can also run `/compact`.

**Gates:** refused when the context compacted in the last two turns, when it refilled right after each of the last compactions, or when `focus` is over 16,000 characters. A second call while one is queued says so. Not available in a subagent. See [compaction and recovery](how-it-works.md#context-window-and-compaction).

```json
{ "focus": "Next: run the e2e suite. Files: src/a.ts", "reason": "Context is near the limit" }
```

## agent

Three tools: `agent` starts a task, `coordinate` lists teammates and reserves files and `sendMessage` messages them (also another running Octocode); vendor CLI work goes through `agent` with `runner`. Each takes only its own fields; a field of another tool, or one an earlier release had (`type`, `context`, `workingCopy`, `mcp`, `headless`, `wake`, `interrupt`, `messages`, `withinMinutes`, `subagent`, `joinGoal`, or `isolate: true`), is refused with the field that replaced it. `fork: true` copies your chat; `forkAt` (an entry id or user message number, `-1` the last) limits the copy to that point and needs `fork: true`. A tool declares its common fields; the description names the rest, which stay valid, and a rejected call returns their schema.

| Tool          | Does                                                                        | Present when                                  |
| ------------- | --------------------------------------------------------------------------- | --------------------------------------------- |
| `agent`       | Delegates a self-contained task to a fresh session                          | main session; a child gets a runner-only form |
| `coordinate`  | Lists teammates; reserves files against others' edits and bash writes       | always                                        |
| `sendMessage` | Steers, asks or reports to teammates; resumes a finished non-isolated child | always                                        |

### Task fields

| Field                                   | Meaning                                                                                                                                                                                       |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `task`                                  | The brief (required, also on resume): goal, proof of done, files, facts it cannot find                                                                                                        |
| `goal`                                  | Panel verb phrase; required for a new child unless `item` names one                                                                                                                           |
| `item`                                  | Item the child updates; claimed here if unclaimed                                                                                                                                             |
| `paths`                                 | Reserved till the report                                                                                                                                                                      |
| `background`                            | Return the id now; the report arrives later                                                                                                                                                   |
| `after`                                 | With `background`: start after each `B<n>`, `agent:<name>`, `job:bash-<n>` ends and `lock:full-run` is free                                                                                   |
| `resume`                                | Continue a finished or stopped child                                                                                                                                                          |
| `profile`, `model`, `skills`, `servers` | Profile (default general-purpose); `provider/id`, `id` or `small`/`medium`/`large` with optional `:off` … `:max`; skills (omit: the profile's; empty: none); MCP servers beyond the profile's |
| `maxRequests`                           | Positive integer request limit, capped by the profile. Stops at 1.5×                                                                                                                                      |
| `resultSchema`                          | JSON Schema for a structured verdict                                                                                                                                                          |
| `hooks`                                 | `off` (default), `decisions` or `all`: your [hooks in the child](hooks.md#hooks-in-subagents)                                                                                                 |
| `cache`                                 | History cache tier: `short` or `long`                                                                                                                                                         |
| `fork`, `forkAt`                        | `fork: true` copies your chat (costly); `forkAt` (needs `fork`): an entry id or user message number (`-1` last) stops the copy at the end of that turn                                        |
| `isolate`                               | `worktree`: private worktree at HEAD, landed with `coordinate` `merge`; `copy`: starts from your working tree                                                                                 |
| `apps`                                  | Desktop profile: the only apps it may control (declared only when the desktop specialist exists)                                                                                              |
| `runner`                                | A vendor CLI; declared only when `runners` names an installed one                                                                                                                             |
| `tasks`                                 | Several tasks in one call; top-level fields are defaults                                                                                                                                      |

At most the configured number of children run at once; more queue. A browser child's window mode is its profile's `headless` setting. See [subagents](subagents.md).

### coordinate

| Field            | Meaning                                                                                                                           |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `action`         | `list`, `lock`, `unlock`, `changes`; a session that starts children also has `join`, `leave`, `stop`, `merge`, `discard`, `grant` |
| `paths`          | `lock`/`unlock`: files or `dir/` (unlock with none releases all); `changes`: only under these                                     |
| `reason`         | `lock`: what you will change                                                                                                      |
| `id`             | `stop`, `merge`, `discard`, `grant`: the child id                                                                                 |
| `branch`         | `merge`: a linked worktree's branch                                                                                               |
| `requests`       | `grant`: requests to add (positive)                                                                                               |
| `goal`           | `join`: your goal                                                                                                                 |
| `since`, `limit` | `changes`: minutes back (default 60), max files (default 20)                                                                      |

For `merge`, name exactly one target, either the child `id` or its linked `branch`. For `join`, omit the goal or supply nonblank text.

Reservations block conflicting edits and bash writes to reserved paths; scripts and other editors ignore them. `merge` and `discard` ask the user. See [reservations and the shell](permissions.md#reservations-and-the-shell) and [worktree merges](permissions.md#worktree-merges).

### sendMessage

If delivery stops mid-batch, check the partial receipt. An interrupted delivery may have reached the recipient. Verify before resending and retry only missing messages.

| Field           | Meaning                                                                                                                                                                    |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `to`            | An agent id, a role, `parent` or `all`; a list sends the message to each in order                                                                                          |
| `message`       | The text                                                                                                                                                                   |
| `replyRequired` | `true` asks for an answer and wakes the recipient; otherwise FYI                                                                                                           |
| `replyTo`       | Message number answered; wakes the asker and closes its ask                                                                                                                |
| `callback`      | A ticket resolved or rejected back to you: `on` (`reply`, `done`, `job.exit`, `agent.ended`), optional `filter` (`ref`, `state`, `job`, `agent`), `note`, `timeoutMinutes` |
| `item`          | Backlog item for the running child `to` (claimed if unclaimed; one recipient)                                                                                              |
| `delivery`      | `wake` (default) wakes an idle named agent; `next` is read at its next step; `interrupt` stops its current step (starters only). Not `wake` with `to: all`                 |

**When the agent uses it:** to delegate work that does not need this conversation, to reserve files before editing next to a teammate, to report to a coordinator. See [communication and results](subagents.md#communication-and-results).

**Gates:** `agent.spawn` for `agent`; `coordinate` `merge` and `discard` ask the user; messages from outside agents are covered by [external messages](permissions.md#external-messages). A child cannot start Octocode children, and read-only roles stay read-only ([subagent asks](permissions.md#subagent-permission-asks)).

```json
{
	"goal": "Write tools.md",
	"task": "Write the doc; verify every field in source.",
	"item": "B280",
	"background": true,
	"reason": "Parallel doc work"
}
```

## notify

Batch totals count changes. A notice already covered by a job or child, or a cancellation that changes nothing, does not count as a new timer.

Asks to be woken at a time or when an event holds. The session keeps working; the notice arrives as a message with the `note`. Up to ten requests are active at once.

| Field        | Meaning                                                                                                                             |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| `op`         | `set` (time), `on` (event), `off`, `list`                                                                                           |
| `note`       | What to do on the notice                                                                                                            |
| `after`      | `set`: once after N seconds                                                                                                         |
| `every`      | `set`: repeat every N seconds (at least 30); `on`: check interval (at least 5)                                                      |
| `cron`, `tz` | `set`: five-field local cron (replaces `after`/`every`); IANA zone                                                                  |
| `event`      | `on`: `agent.ended`, `item.state`, `item.changed`, `peer.landed`, `path.unlocked`, `machine.load`, `check.result`                   |
| `filter`     | `on`: `ref`, `state`, `path`, `agent`, `epic`, `change`, `command`, `perCoreBelow`, `perCoreAbove`, `for`; each event takes its own |
| `check`      | `on`: a small model judges the condition (paid on every check)                                                                      |
| `once`       | `on`: first notice only; `false` keeps listening                                                                                    |
| `maxRuns`    | Stop after N notices (default 20)                                                                                                   |
| `deadline`   | Seconds to expiry (`on`: 3600)                                                                                                      |
| `id`, `all`  | `off`: one id, or `all: true` for every one; `list`: `all` adds ended ones                                                          |
| `items`      | Batch entries                                                                                                                       |

`filter.command` polls a shell command for free and notifies at exit 0. `list` also names what notifies without asking: running children (their report) and background jobs (their exit).

**When the agent uses it:** to wait for a condition or a time without blocking a turn, instead of `sleep` in a loop. A subagent cannot set a cron wait.

**Gates:** a `filter.command` runs unattended, so it is decided as the `bash` call it is. Behavior: below.

```json
{
	"op": "on",
	"event": "check.result",
	"filter": { "command": "test -f out/done" },
	"note": "Build finished",
	"reason": "Wait for the build"
}
```

### How times and events behave

`notify` (`op` `set`, `on`, `off`, `list`) asks to be notified when a time comes or an event holds, and the session keeps working meanwhile: the notice arrives as a message with the note. Times use `set`; something outside the session uses `on`, named after DOM `addEventListener` and `removeEventListener`.

| Call                    | Fires                                                                                                                                                      |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `set` `after`           | once after N seconds                                                                                                                                       |
| `set` `every`           | every N seconds (at least 30), up to `maxRuns` (default 20) or a `deadline`                                                                                |
| `set` `cron` (+ `tz`)   | on a calendar schedule of five cron fields (see [Scheduled tasks](#scheduled-tasks)), up to `maxRuns` (default 20) or a `deadline` (default 7 days)        |
| `on` `event` + `filter` | once when the event happens; stops at its deadline (default an hour) and says so                                                                           |
| `on` ... `once: false`  | each time the event turns true again, up to `maxRuns` wakes (default 20) or the deadline; a condition that stays true wakes once                           |
| `off`                   | `id` from `set` or `on` stops that wait; `all: true` stops every one                                                                                       |
| `list`                  | the active requests (`all: true` adds ended ones), then what notifies you without asking: running children (their report) and background jobs (their exit) |

### Scheduled tasks

`set` with `cron` repeats the note on a wall-clock schedule: `0 9 * * 1-5` is weekdays at 09:00 in the session's local time, or in `tz` (an IANA name such as `Europe/Paris`). It is the same request as any other: it counts toward the ten active requests, shows in the footer count and the agents panel (`cron 0 9 * * 1-5 · run 1 of 20`), and `off` and `list` handle it. `/loop <interval> <prompt>` (for example `/loop 10m run the tests`) sets one from the command line: the interval is a number and `m`, `h` or `d`, rounded to an even step at least 5 minutes apart (`1m` runs every 5m, `7m` every 6m), and the reply says when it rounded. `/cron` lists the session's scheduled tasks or deletes one (`/cron delete <id>`).

| Rule          | Detail                                                                                                                                                                                 |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fields        | Minute, hour, day of month, month, day of week, with numbers, `*`, `,`, `-` and `/` only; no names, no seconds, no `L`, `W` or `?`. Day of month and day of week both set means either |
| Closest runs  | Two runs are at least 5 minutes apart; a faster schedule is refused (use `every` for a short fixed interval)                                                                           |
| Clock changes | A time the clock skips runs once just after the gap; a repeated time runs once                                                                                                         |
| Jitter        | Each job runs late by a fixed amount, up to half its period and at most 30 minutes, so many sessions do not fire together; none at a 5-minute period                                   |
| Delivery      | The note arrives as a prompt after the session is idle, never in the middle of a turn. A run still queued when the next one is due is not queued twice                                 |
| Expiry        | A schedule ends after `maxRuns` (default 20) or its `deadline` (default 7 days, at most 30); the last run says it is the last                                                          |
| Missed runs   | Requests belong to one session and end with it. When the session resumes, a run missed while it was away fires once, unless it is more than one period late: then it is skipped        |
| Subagents     | A subagent cannot set a cron wait                                                                                                                                                      |

Unattended runs spend money, so a schedule the agent sets is guarded. A session with a screen asks once, naming the schedule and its limits; a session without one (print, JSON, RPC) refuses unless the global `timer.cron.enabled` is `true`. `/loop` asks nothing: you typed it, and its reply names the schedule, when it ends and the spending cap, which applies to it too. The global `timer.cron.maxUsdPerSession` (default `2`) caps what the session may spend, in US dollars, since its first scheduled task was set: past it, the next due run does not happen and the task ends `failed`. Project settings cannot change either.

The events `on` accepts are a closed list. Any other name is refused with the choices, and an event that already wakes the session (a child's report, a job's exit, mail) is refused as unnecessary.

| `event`         | `filter`                                                                                                                                                                                                                  | Holds when                                                                                                                                                                                                           |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `item.state`    | `ref` (several comma-joined: any), `state`                                                                                                                                                                                | the backlog item is `todo`, `ongoing`, `done`, `closed` or `ready` (`dependsOn` all done)                                                                                                                            |
| `item.changed`  | `ref` (comma-joined), `epic` or `path`; optional `change` (comma-joined: `created`, `claimed`, `released`, `reassigned`, `done`, `closed`, `reopened`, `paths_changed`, `blocked`, `unblocked`, `note`, `step`, `edited`) | another writer changed a matching item since the wait started; the wake names each change (a change this session wrote never counts)                                                                                 |
| `peer.landed`   | `ref`; optional `path`, `agent`                                                                                                                                                                                           | the peer's item is `done` or `closed`, was released, its reservation on `path` was released (`path` must be reserved when the wait starts), or the peer (`agent`, else the item's holder) ended; the wake says which |
| `path.unlocked` | `path`                                                                                                                                                                                                                    | no other agent's reservation covers the path; the path `full-run` means nobody holds the host's full-run lock, and the wake names the holder it waited on                                                            |
| `agent.ended`   | `agent`                                                                                                                                                                                                                   | the named agent ended; a name no agent or session here ever had is refused                                                                                                                                           |
| `machine.load`  | `perCoreBelow` or `perCoreAbove`, optional `for`                                                                                                                                                                          | the stored load per core is below or above the limit for `for` samples ([machine monitor](monitoring.md#machine-monitor))                                                                                            |
| `check.result`  | `command`                                                                                                                                                                                                                 | the shell command exits 0                                                                                                                                                                                            |

A file or a port is a `command`: `test -e path` notifies when a file exists, `nc -z localhost 3000` for a listening port. `check` (beside any event) adds a question a small model judges once the event holds.

The event catalog also names what wakes a session without asking (`agent.report`, `agent.message`, `job.exit`, `item.ready`, `monitor.alert`, `hook.feedback`, `wake.retry`, `peer.notice`), each with its payload, dedupe key and one-line row label.

| Behavior    | Detail                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Persistence | Requests belong to one session and survive restart and resume; a missed wake comes once; two processes never fire one twice; at most 10 active per session; `off` takes the id `set` or `on` returned (`all: true` stops all); erasing a session removes its requests                                                                                                                                                                                            |
| Wake        | A follow-up message that starts a turn; the footer counts active requests; a headless run waits for the next wake before it ends                                                                                                                                                                                                                                                                                                                                 |
| Polling     | Events poke a check; a safety-net poll (30 s; 60 s for `item.state`, `item.changed`, `peer.landed` and `agent.ended`; 15 s for `check.result`; or `every` with a 5 s minimum on `on`) catches misses; a check that finds nothing writes nothing                                                                                                                                                                                                                  |
| `check`     | A question beside one event: after the event holds and its evidence (up to 6,000 characters) changed, at least 30 s after the last call, the `small`-route model returns `met`, `not_met` or `unsure`; only `met` wakes. Caps: $0.01 per judgment, 5 judgments or $0.05 per wait, $0.25 per session; hitting one ends the wait `failed` with `check budget`. Off until `timer.check.enabled` (global settings only) is `true` or you answer a first-use question |
| Permissions | A `check.result` command is gated as the `bash` call it is when set, and against plan mode and read-only roles each time it runs                                                                                                                                                                                                                                                                                                                                 |

Stopping or switching sessions cancels running checks and removes their watchers; persisted requests remain available when that session resumes. Turning a request off also cancels its running check. Late results cannot wake a stopped session. Command checks keep a bounded output tail while running: the last 2,000 characters, with a marker when earlier output was omitted.

## askUser

Use `type: "text"` for free input. Explicit `choice` and `multi` questions require at least two distinct usable options. When the type is omitted, a question with no options accepts free text.

Asks the user what only they can answer, including a child's question.

| Field       | Meaning                                                                                                                                                  |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `questions` | Up to 4. Each has `question` (one sentence), optional `header` (tab label), `type` and `options`                                                         |
| `type`      | `text`, `choice` or `multi` (pick several)                                                                                                               |
| `options`   | 2 to 4 of `{ label, description }`; `description` (trade-off or evidence) is required; the first label ends ` (Recommended)`. The UI adds a write-in row |
| `timeout`   | Seconds; only routine questions may time out to the recommendation                                                                                       |
| `forward`   | A child's message number: its question leads yours                                                                                                       |

**When the agent uses it:** for decisions, approvals and facts it cannot find. If nobody can answer (headless), the call is cancelled and says no approval was given; the agent continues within existing authorization and reports what stays blocked. A decline is not approval.

**Gates:** none of its own. An answer never replaces a tool's [permission](permissions.md) check.

```json
{
	"questions": [
		{
			"question": "Which database?",
			"options": [
				{ "label": "SQLite (Recommended)", "description": "No server; fits local use" },
				{ "label": "Postgres", "description": "Shared access; needs a server" }
			]
		}
	],
	"reason": "Choose storage"
}
```

### Questions to a person

`askUser`, permission prompts (native, external-agent, subagent) and a subagent's relayed questions are one typed question (`text`, `choice`, `multi`, `confirm`, `approval`) that a reply answers by option id. `askUser` takes at most four questions of two to four options.

| Frontend     | Behavior                                                                                                                                                                                                                                                                                                                       |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Terminal     | tabbed ask dialog for an `askUser` batch; a permission prompt is a card                                                                                                                                                                                                                                                        |
| RPC          | with `--rpc-ask`, one `ask` request carries the batch; a permission prompt adds `header`, which a subagent's parent reads to answer prompts its own mode allows. Without the flag, questions arrive as `select`, `confirm`, `input`, and a permission `select` still carries `approval`, `permission`, `ask` for older clients |
| Web          | the session list shows approvals and questions from the `ask` event; answered with `replies`                                                                                                                                                                                                                                   |
| ACP          | elicitation form; approval is a permission request                                                                                                                                                                                                                                                                             |
| Print, no UI | refused                                                                                                                                                                                                                                                                                                                        |

A subagent always runs with `--rpc-ask`; its parent relays each question and checks the replies against what it showed.

The web workspace and RPC clients answer a whole batch or a multi-select with one reply per question; the reply is checked against the questions, and a reply that does not fit is refused.

### Optional reasons and timeouts

Every `askUser` option carries a reason (why to pick it: its evidence or trade-off); the question is refused without one, and the card shows each reason under its option, the recommended one first.

An `askUser` call may set `timeout` (seconds) for a routine go-on question, such as "continue to the next backlog item?". Without it a question waits until answered, as always. With it, every question must be a choice or multi question with a `(Recommended)` option, or the call is refused. When the time runs out unanswered the recommended option (all recommended options of a multi question) is taken, and the result marks those answers `(auto: no answer in Ns)`, repeats the reason, and says a timed-out default is not approval: spending money, destructive or irreversible steps and permissions stay blocked. The card shows `auto: <option> in 18s`, and in the terminal any key, click or wheel stops the countdown for that dialog. On the web card, the first click, key or input stops it too. Permission and approval prompts never time out.

| Frontend | Countdown                                                                             |
| -------- | ------------------------------------------------------------------------------------- |
| Terminal | the card line above; interaction stops it                                             |
| Web      | the same line, counted from the card's appearance; the first interaction stops it     |
| RPC      | the question carries `timeoutSeconds`; the host dismisses the dialog when it runs out |
| ACP      | the elicitation form's description names the default and the seconds                  |

## render

Draws a status or table in the transcript, or asks a confirm or form through the same dialog as `askUser`. Main session only.

| Field        | Meaning                                               |
| ------------ | ----------------------------------------------------- |
| `type`       | `status`, `table`, `confirm`, `form`                  |
| `title`      | Heading (required)                                    |
| `body`       | Text                                                  |
| `rows`       | `table`: rows of strings; the first row is the header |
| `fields`     | `form`: `{ id, label, options? }`                     |
| `permission` | `true` waits for the user's accept                    |

A `table` shows up to 50 data rows and 8 columns. Plain text clips cells at 40 characters and the structured display at 160. The result reports clipping separately. A `form` asks up to six `fields`. Each accepts free text or a choice from 2 to 8 options.

Use a unique, nonblank ID of at most 128 characters per form field. The confirmation step reserves `proceed`. Shorten long IDs before submitting the form so answers remain associated with the correct field.

**When the agent uses it:** to present a result the user should scan, or to confirm before a step.

**Gates:** it changes nothing and has no permission check. `permission: true` adds an accept step but never skips a tool's own check. A `confirm`, or any call with `permission: true`, that is not answered `Yes` ends with a note not to proceed. Without a screen (print or headless) the call fails.

```json
{
	"type": "table",
	"title": "Results",
	"rows": [
		["Suite", "Status"],
		["unit", "pass"]
	],
	"reason": "Show results"
}
```

## skill

Loads listed skills by name or path. Quoting a skill block in unrelated tool output does not register a load. A repeat request can reuse an actual skill already in context.

| Field   | Meaning                                                                         |
| ------- | ------------------------------------------------------------------------------- |
| `names` | Skill names or paths from the listing in the tool description; several per call |

**When the agent uses it:** before starting, it loads the best match. A skill's `SKILL.md` may link `scripts/`, `references/` and `assets/`. Files it writes go under `<workspace>/.octocode/agent/`. The tool is hidden when no skill is enabled. A call that loads nothing fails and names every refusal. See [skills](skills.md).

**Gates:** read-only.

```json
{ "names": ["octocode-local-research"], "reason": "Trace callers" }
```

### Debugging and resuming other tools' sessions

Stopped-state inspection and profiling are a skill, not a tool: the `octocode-debugging` core skill teaches batch lldb, gdb and pdb runs, a Node inspector script and profile summaries through `bash`, under the shell permission gate. Ask: "debug why this crashes with lldb".

#### Resuming other tools' sessions

The `resume-external-harness` core skill finds sessions Claude Code (`~/.claude/projects/`), Codex (`~/.codex/sessions/`), Cursor (`~/.cursor/` and its app data), the Antigravity CLI `agy` (`~/.gemini/antigravity-cli/`, resumed with `agy --conversation <id>`) and Octocode itself (`.octocode/agent/sessions/`, resumed with `octocode --resume <id>`) recorded for the repository, its folders and git worktrees. It lists them with last activity, run length and location, prints one as a digest (compaction summary, files edited, last turns, native resume command) and reports each worktree's changes, unmerged commits, sessions and a suggested prune, repair or remove command. It only reads (Cursor's and Antigravity's SQLite files open immutable) and runs no git command that changes anything. Ask: "continue my last Codex session for this repo".

## configuration

A project setting targets the session directory’s `.octocode/settings.json`, including in a subdirectory of a repository. Check the file shown in the approval prompt. Set global-only keys such as `terminal.nextSteps` at global scope. Credential-bearing values are redacted in tool replies.

Reads or changes settings, enabled tools, MCP servers and skills.

| Field   | Meaning                                                             |
| ------- | ------------------------------------------------------------------- |
| `op`    | `list`, `get`, `set`, `unset`, `enable`, `disable`, `add`, `remove` |
| `id`    | A settings key, or `kind:name`; `list`: a filter                    |
| `value` | The new value for `set` and `add`                                   |
| `scope` | `global` or `workspace`                                             |

**When the agent uses it:** when you ask it to change a setting, switch a server or skill on or off.

**Gates:** every change asks you, showing the key, scope, file and old and new value. Security-relevant keys (permissions, sandbox, hooks, MCP servers, plugins, harnesses, research paths, provider-key inheritance, retention and similar) carry a highlighted warning. The workspace scope works only in a trusted folder. Subagents do not get the tool: a child that needs a change tells its parent. This holds in every permission mode, `bypass` included; a session with no dialog (headless, print) refuses the change and tells the model to ask you to run `/settings`. A decline changes nothing and each decision is recorded in `/permissions log`. See [configuration](configuration.md#changing-configuration).

```json
{
	"op": "set",
	"id": "bashBackgroundAfterSeconds",
	"value": 60,
	"scope": "workspace",
	"reason": "Move long commands sooner"
}
```

## models

Lists enabled models with size, context and output limits, cost and abilities, plus provider quota, health and spend. Use `routes` for task choices before a delegation.

| Field      | Meaning                                               |
| ---------- | ----------------------------------------------------- |
| `routes`   | `true` adds routes. `false` hides them with filters too. |
| `provider` | A provider, or an external vendor/runner id           |
| `size`     | `small`, `medium`, `large`                            |
| `ability`  | One model ability                                     |
| `query`    | Provider or model text. Alone, also finds route names.                      |
| `scope`    | `connected` (default) or `catalog` (also unconnected) |
| `check`    | `true` tests credentials (may cost)                   |
| `offset`   | Continue a large inventory at this zero-based row     |

**When the agent uses it:** to pick a model for a subagent, or to see quota and spend. See [models](models.md) and [smart routing](smart-routing.md).

**Gates:** read-only, except `check: true`, which calls providers. It runs beside other reads and its result can arrive as a job message.

```json
{ "routes": true, "size": "small", "reason": "Pick a cheap reviewer" }
```

## Related

- [Subagents](subagents.md), [monitoring](monitoring.md), [backlog and archive](backlog-and-archive.md), [browser and desktop](browser-and-desktop.md): the other pages behind a tool.
- [Permissions](permissions.md): modes, invariants, grants.
- [MCP](mcp.md) and the [MCP reference](mcp-reference.md): server tools and exposure.
- [Memory](memory.md) and [skills](skills.md).
