# Web workspace

`/web` opens a browser page for the running session: follow the agent, send messages, answer approvals and questions, and manage the backlog board. One user-level web daemon serves the page for every session; it runs on your machine only (loopback; `/web` opens it with a one-time code). `/backlog` (and `/backlog web`) opens the same page as `/web backlogs`.

| Command         | Opens                                            |
| --------------- | ------------------------------------------------ |
| `/web`          | Activity: live agent output, composer, approvals |
| `/web backlogs` | The task board                                   |
| `/web item B90` | The sheet of one backlog item                    |
| `/web stop`     | Nothing: stops the [web daemon](#web-daemon)     |

```mermaid
flowchart LR
  T[Terminal session] -->|/web| S{Daemon starts and the session attaches?}
  S -->|yes| D[Web daemon: all sessions, all repositories]
  S -->|no: warning with the reason| P[This session's own server]
  P --> W[App window or browser]
  D --> W
  D -->|/remote| R[Another device]
```

## Where the page opens

| Setting      | Values                    | Default  | Effect                                                                                                                                                                                                                                                                   |
| ------------ | ------------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `web.window` | `app`, `browser`          | `app`    | `app`: a Chrome, Edge, Chromium or Brave app window with a fresh temporary profile (no extensions or sync, removed when the window closes, not incognito). `browser`: your default browser. Without a Chromium browser `app` falls back to `browser` and `/web` says so. |
| `web.theme`  | `system`, `light`, `dark` | `system` | Page colours; the theme control in the page changes it.                                                                                                                                                                                                                  |
| `web.sound`  | boolean                   | `false`  | A chime with each notification; the **Sound** toggle in the page changes it.                                                                                                                                                                                             |

Run `/web` again to reopen a disconnected workspace. A page whose server is gone (the daemon stopped or restarted, or the fallback's session ended) stops retrying after a few failed attempts and says to reopen it with `/web`. Over SSH, or on Linux with no display, `/web item` prints the address instead of opening a browser; VS Code and Cursor terminals turn it into a link their port forwarding resolves. With `OCTOCODE_OPEN_BROWSER=0`, `/web` prints it too. A printed address carries a one-time code: it opens the page once, within 5 minutes, then answers `401`, so the copy in your scrollback is soon spent or expired. Only the terminal shows the code; the copy of the notice that reaches the session's pages and the devices following it reads `[redacted]`. In fullscreen mode, backlog ids in tool results are links (see [terminal UI](tui.md#links-images-notifications)); a click runs `/web item <id>` with a fresh code.

## Web daemon

`/web` starts one detached, user-level daemon, or reuses the one running, and opens its page on the current session. Every top-level session accepts the daemon when it starts (an owner-only local endpoint), so the page lists them all; subagents are never listed. The daemon keeps running after the session that started it closes and exits ten minutes after its last tab, attached session or relay device (`OCTOCODE_WEB_DAEMON_IDLE_MINUTES`).

The daemon's process is `octocode-agent-web-<pid>`, and `/processes` lists it in every folder. `/web stop` ends it now: it gives up its address at once, so the next `/web` starts a new daemon, and closes its pages and published links within 30 seconds; sessions keep running. A script stops it with `kill <pid>`, the pid from `octocode remote list --json`. `/remote stop` only stops publishing. Scripts read the session list with [`octocode remote list --json`](remote.md#remote-list-output); the daemon's HTTP routes serve its page and are not an interface.

If the daemon cannot start or this session cannot reach it, `/web` warns with the reason and opens the session's own server instead. That fallback page opens with a one-time code too, and closes with its session.

| Web daemon (default)                                                                                                                     | Session's own server (fallback)         |
| ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| One daemon for every session; keeps running after the launching session closes                                                           | One server per session; closes with it  |
| Lists live sessions (blocked ones first) and opens the current one; any workspace's board from the [switcher](#workspaces-and-addresses) | That session and its repository's board |
| Board edits from the launch page and control links, never view links                                                                     | Board edits from the launch page        |
| Machine Settings on the home page, and Settings on every workspace and session page                                                      | Settings view for this repository       |
| [`/remote`](remote.md) publishes it to another device                                                                                    | Not available                           |

Each listed session shows its activity light with the terminal footer's word, capitalized: **Working**, **Needs you**, **Compacting**, **Failed**, **Stopped**, **Idle** and the rest ([activity light](tui-design.md#activity-light)), the words `octocode remote list` prints. The session header shows the same light in its own words while the session works, waits or failed (for example **Running**, **Waiting for you**, **Stopped**) and nothing while it is idle.

A board edit on either page is recorded the same way (you, on the web, under the session whose page sent it) and repaints the backlog counts in that session's footer; an edit on the daemon page repaints every attached session of that repository.

### Workspaces and addresses

Each workspace has its own address and its own board. The view and its filters stay in the part after `#`, so an address can be bookmarked and followed with the browser's back and forward buttons.

| Address                         | Opens                                                                                |
| ------------------------------- | ------------------------------------------------------------------------------------ |
| `/`                             | The machine home: **Sessions** and the machine's **Settings**                        |
| `/w/<id>/#board`                | One workspace's board; any other view works too, such as `/w/<id>/#table?state=todo` |
| `/w/<id>/s/<session>/#activity` | One session of that workspace; the home's **Open session** links use this form       |
| `/?s=<session>`                 | The session `/web` opened; the launch page keeps this form                           |
| `/?r=<id>`                      | An older workspace link: the page rewrites it to `/w/<id>/` and keeps the view       |

`<id>` is the workspace's id in the machine's workspace catalog. A page shows only the board of the workspace in its address: switching workspaces replaces the board, its live connection and any open form, so a board never mixes items from two workspaces.

The workspace name at the top left of the header is the switcher. Click it or press `W` to open a search over every workspace the daemon knows:

- **Pinned** comes first, then **Recent** (the last 8 workspaces you opened), then **All workspaces**. A Git worktree is listed under its main checkout as `main › worktree`.
- Type to filter, move with the arrow keys, and press `Enter` to switch in place, or `⌘Enter` (`Ctrl+Enter`) to open the workspace in a new tab. `Escape` closes the list.
- The star on a row pins or unpins it (up to 20 pins).
- A switch keeps the current view and drops its filters and any open item, which belong to the previous workspace.

The command palette (`⌘K` or `Ctrl+K`) lists the same workspaces as **Switch to …** entries. Pinned and recent workspaces are saved as `web.workspaces` in the global settings, because each app window starts with an empty browser profile. A page that may not save them, such as a [published](remote.md) view link, keeps its pins until the page closes.

### Settings page

Settings follow the page you are on, on the daemon and on the fallback server alike. A session's page shows that session and its workspace. A workspace page without a session shows that workspace's trust and its own settings file. The machine home's **Settings** shows only the machine's settings; open a workspace with the switcher to change its settings. Writes work from the page `/web` opened, not from a [published link](remote.md).

| Panel                | Shows                                                                                                                           | Change it here                                                                                                                                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Provider sources     | Octocode and Pi, on or off                                                                                                      | Pi on or off ([providers](providers.md))                                                                                                                                                                             |
| Provider credentials | Where each provider's key comes from, never its value; the base URL each provider uses and where it comes from                  | Set or clear a key (with an optional host, and region where the provider has them), sign in, turn a provider off; for a custom provider in Octocode's `models.json`: edit its host, edit a model's limits, remove it |
| Settings             | Default provider and model, and requests per minute with its default, each with the file that sets it                           | Global or workspace value (requests per minute: a whole number, 0 for off)                                                                                                                                           |
| Subagent models      | What `small`, `medium`, `large` and each subagent profile run on for the startup model, and what chose it (as `/modelsettings`) | Read-only: change `subagents.models` or a profile                                                                                                                                                                    |
| Harness              | The `/harness` switches: harnesses, MCP servers, skills, hooks, plugins and extensions                                          | Turn each on or off, globally or for the workspace                                                                                                                                                                   |
| Security             | Every hook, MCP server and skill from outside Octocode, with its state, rating, findings and what changed since you approved it | Approve, deny or forget, as `/security` does                                                                                                                                                                         |
| Tools                | How much of each native and MCP tool a session sends to the model, and what decided it                                          | Pin a tool, globally or for the workspace                                                                                                                                                                            |

A key set here asks for the same optional host as the terminal sign-in (OpenAI, Anthropic and Amazon Bedrock, which also asks for a region and, for a host whose name does not tell, the API). The host must be https, or http for localhost, with no user, password, query or fragment. Replacing only the key keeps the saved host; **Clear** removes key and host together. Key and host are saved as one credential: in the OS keychain with only a reference in `auth.json`, or in `auth.json` after you confirm plain text when there is no keychain. Edit host, Edit limits and Remove on a custom provider change Octocode's `models.json` as the terminal's provider page does; Remove also deletes the provider's saved key from the keychain. A `models.json` with comments is left unchanged and the page shows the reason.

The Harness panel writes the same settings and MCP files as `/settings enable|disable` and never changes Claude Code, Codex or Cursor files. Filter by name or path; a row that is always on has no switch, and a server the security review holds back reads `not checked: off until you approve it in /security` in place of On or Off. A running session applies a switch on `/reload` (MCP servers in the next session); the panel shows what each switch did. Only the page opened from the terminal sees the panel: a published link cannot read or change it, because its rows name your files.

The Security panel lists what `/security` lists and records decisions through the same guard, so a decision made here holds in the terminal and the reverse. Approving or denying asks for a confirmation of the content shown. Like the Harness panel, only the page opened from the terminal sees it.

The Tools panel has one table for the native tools (every tool registered in the session, including the `mcp` tool) and one per enabled MCP server. Each row shows the tool's state, what decided it, and its pin ([what the states mean](configuration.md#tool-exposure)).

- **State.** On a session's page the state is what that running session declared, and core native tools are listed as always direct; the daemon asks the session for it. On a Settings page with no session (the machine home or a workspace page) no session answers: native tools show what a new session would declare, and a server lists only its pinned tools. A session from an older Octocode cannot answer either, so its page shows the same.
- **Pin.** Choose `Direct`, `Deferred` or, for an MCP tool, `Hidden`; `No pin` removes it. An MCP pin is saved as that tool's `toolExposure` entry in `mcp.json`, a native pin under `nativeToolExposure` in `settings.json`, in the global files or the trusted workspace's. Another tool's file (Claude Code, Codex, Cursor) is never changed: the pin is saved as an override in Octocode's own file.
- **When it applies.** A pin applies from the next session. A running session keeps what it declared, because the declared tools are part of its cached prompt; the row then shows both, for example `Direct` with `Deferred from the next session`.

Like the Harness panel, only the page opened from the terminal reads or changes the Tools panel.

The Research tools panel lists every setting of the bundled research tools (`@octocodeai/octocode-mcp`) with its value, its default and where the value comes from: the environment, your Octocode `.env`, a project `.env` or `.octocoderc`, or the default. The panel asks the research CLI and changes settings through it, so it matches `octocode-mcp config list`. Save writes your Octocode `.env`; Unset removes the key from that file only, so a value from the environment or a project file stays and is shown as such. API keys are never shown: a key row says only whether one is set and where, with a write-only field to add or replace it. Changes apply to new sessions. Only the page opened from the terminal reads or changes this panel, and a change needs the page's own origin.

## Activity

- The composer names the terminal session that receives your message. Start a task, guide current work or queue a follow-up; replies stream into the page and the terminal.
- Draft text and message mode survive navigation between sessions and reloads in the same browser tab. The tab keeps up to ten recent drafts, with a 64K-character limit per draft and 256K total. Larger drafts remain in the current composer but are not restored after navigation or reload. Sending clears that session’s saved draft. Attachments are not saved.
- Receipts tell received, queued and handled apart from the agent's answer. The last three sent messages stay in memory so a failed send can be restored without overwriting a newer draft. While disconnected you can keep drafting; sending and stopping wait for reconnection.
- **Approvals and questions:** the page and the terminal race for the first answer, and the page says why an answer was not taken (for example, already answered in the terminal). The permission gate still decides. Every permission prompt shows as an approval; editor and custom dialogs stay terminal-only. A background subagent's approval relayed to the session also shows as needing you.
- **Agent mail** shows as a card: the sender, its role and the recipient, then the message number, kind, forwarder and time. Bodies render as Markdown and fold after three lines.
- **Tool output** that is a JSON document is indented and coloured by token type.
- **Under the composer** a usage strip reads as the terminal footer does: `Context 41% of 115k` (warning from half the window, danger as compaction nears), `Σ` with money apart from the plan's share (`Σ ≈$1.24 · ~$3.10 plan`; the tooltip explains it), and each plan quota window at 70% or more, fullest first (`quota 5h 82% · resets 14:20`, danger from 90%; another provider's window names it).
- **Model and thinking**: the model chip names the model and its provider's kind (subscription, local and so on), and it and the thinking select switch the running session. With no usable model the chip reads **No model** and opens Settings → Providers. A reply that failed on a credential links to Settings → Providers.
- Requests time out after 15 seconds. A timeout does not prove a write failed: check the item or activity before retrying. Retries keep their request id, so an accepted request is not repeated.

Earlier conversation and session updates show up to 100 cards at a time. **Older loaded** and **Newer loaded** move through the records already fetched; **Load earlier** fetches another page from the session. **Search loaded history** searches those fetched records, including pages currently out of view. Clear the search to return to your previous page. An `archive:…` or `transcript:…` anchor in a message opens the recorded text it names (author, time and **More** for long text) and reads as unavailable when the history is missing or expired; a view-only link can read it.

In an interactive session, open **Terminal commands** from the command palette (`⌘K`, then **Go to Terminal commands**) to search the same slash commands, aliases, extensions and skills as the terminal. Select a command, enter its arguments and choose **Run**. For example, run `/settings` to open its configuration picker. Use the dialog controls to select or cancel. Commands operate on the attached terminal session. Host actions such as copying use that machine’s clipboard. The local launch link grants access to Terminal commands.

A **Pending question** button appears in the session header when the agent asks for input. Open it from any tab, or answer directly on **Activity**.

Other views: **Profiler** ([below](#profiler)), **Settings** ([below](#settings-page)) and **Audit** ([below](#audit-and-comments)). The header holds the [workspace switcher](#workspaces-and-addresses), the tabs, what needs you, connection state, the command palette (`Ctrl+K` or `⌘K`), **New item**, and a **⋯** menu with theme, notifications, terminal and board statistics. The window title names the view and is prefixed by the number of items waiting for you.

## Profiler

| Panel    | Shows                                                                                                                                                    |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Overview | Agent hierarchy, current activity, context by layer, token usage and findings                                                                            |
| Cache    | Each agent's cumulative cache usage beside its latest request, context, recorded cache group and lifetime; **Inspect layers** opens the request evidence |
| Trace    | Requests, tool calls, waits and timing phases on a shared timeline                                                                                       |
| Messages | Delivery and reply state between agents                                                                                                                  |
| Insights | Findings with evidence to inspect before deciding on a fix                                                                                               |

Cache segments use provider-reported prompt tokens; output is separate. Context uses the latest completed request plus its reply. A missing window or unavailable profile is shown as unknown. Layer estimates are labelled. A recorded cache lifetime does not guarantee a future hit.

```mermaid
flowchart LR
  A[Agent requests and team messages] --> P[Session profiler]
  P --> W[Web panels]
  P --> C[octocode profile]
  P --> T[archive profile source]
  W --> E[Inspect evidence]
  C --> E
  T --> E
  E --> B[Backlog research and root cause]
```

No browser is needed to diagnose a run. Use `octocode profile --insights` or `octocode profile --agent <id> --request <n>`; `--session <id>` selects a stored session. Agents, including subagents, use `archive` with `op: "list", source: "profile"` and a reason. Its overview includes context and findings; `agentId` and `request` select the evidence.

## Backlog board

Columns: Backlog, To do, In progress, QA, Done, each with a count. QA holds in-progress items while their review runs and shows the round (`QA round 1/2`) and the last verdict. A card shows the title, a priority dot, tag chips, a task tally (`3/5`) with a bar, time in its state, tokens and cost (`12.3k tok · $0.42`), a `quick` badge for small items, dependency warnings and the assignee. The item detail adds time per state, spend per task and session, spend shared with other items as an upper bound (`+ up to $0.40 shared`), and its agent runs with duration and cost. Item rules and commands: [commands](commands.md) (`/backlog`) and the [entity model](https://github.com/bgauryy/octocodecode/blob/main/docs/ENTITIES.md).

An item's **Work flow** shows its current stage, owner and blocking dependencies. Research and root-cause notes should name the trigger, mechanism, evidence and verification; unverified causes stay labelled hypotheses. Use evidence links for saved research and RFCs so the item opens the supporting document in [Docs](#docs-tab). Closing an unneeded item is distinct from completing it with verification.

| To do this              | Do this                                                                                                                                                                      |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Move a card             | Drag it; or focus it, `Space` to lift, `Left`/`Right` to pick a column, `Space` or `Enter` to drop, `Escape` to cancel; or **⋯** → **Move to…**                              |
| Reorder inside a column | Drop between two cards, or `Up`/`Down` while lifted. Columns list hand-ordered cards first by rank, then priority.                                                           |
| Add an item             | **+ Add a card** under Backlog or To do (title only), or **New item**                                                                                                        |
| Close or reopen         | **⋯** → **Close…** (kind, reason, the duplicate's target) or **Reopen…** (needs a note). Closed items sit in a collapsible **Closed** list; closing shows an **Undo** toast. |
| Find work               | Search task fields, comments, notes and completions; filter by priority, type, assignee, tag, readiness or **Needs attention**; sort by priority or recent updates           |
| Other views             | **Backlog** (queue rows), **Table**, **Tree** (epic → item → task). Closed items stay hidden until **Show closed** is on.                                                    |
| Inspect an item         | Select it for details and history. **Actions** holds Edit, Correct result, Close…, Add task and Add comment. `Escape` returns to the previous view and filters.              |

Search matches all entered words across the item’s fields, regardless of word order; a file or folder path also finds related paths. **Ready to start** excludes epics, whose child items are the executable work.

Board statistics count **Closed** separately from **Done**. Closed items do not contribute to completion cycle time; in Table view, enable **Show closed** to filter them by state.

**Needs attention** shows stale claims (in progress, but the assignee is not a running session) and open items with no change or note for the workspace's idle period. The counts above the board (ready to start, blocked, in QA, need attention) follow the other filters, and each one toggles its filter. An old `#attention` link opens the board with **Needs attention** on.

What a drop does: **In progress** checks the goal and reason and claims the item as you; **Done** opens the completion editor; moving a done or closed card back asks for a reopen note; an epic does not move because its state follows its items. A refused move snaps back with the reason.

Tree view: an epic has **Add item**; an item has an **Epic** select and **Add task**; each task has a state select, **Edit** and move up/down (`Alt+ArrowUp` / `Alt+ArrowDown`). **Session tasks** groups tasks with no item, with **Promote to item** and **Move under item**.

An agent can finish an existing checklist step with `backlog step`, giving its task reference and a result note. The board updates the task tally and shows the saved result beneath the step. Finishing a step leaves its item open; the item still needs its own completion and verification. A dropped step must be reopened on the board before an agent can finish it.

An agent's completion can cite a shell receipt from a `bash` call with `verify: true` (`receipt`: the id the result printed, or `latest`); a receipt from another session is refused. The item's text details then show **Evidence**: **Recorded check** (the command finished with exit 0 and nothing changed the workspace since), **Reported** (no receipt, or a nonzero exit), **Skipped** (the QA review did not run) or **Stale** (a later edit or another process moved the workspace on). A zero exit proves the command succeeded, not that the goal is met. The stored command has credentials redacted.

The terminal footer and the connected session's web header show completed steps out of the total for that session and its ongoing items. Dropped steps are included in the total and labelled separately. The web header links to the task tree; after disconnection it marks the progress as cached. Changes from a child agent or another board refresh the terminal counts while work continues.

The board updates live over an authenticated local WebSocket and reconnects on its own; it never overwrites an open edit form. Changes from other agent processes show within about half a second, and stale saves are refused so another session's changes survive. A read-only page (a view link, or a daemon page without a write token) offers no drag, **+ Add a card** or write actions.

### Hand work to an agent

| Action                                    | Effect                                                                                                                                                                                                           |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Implement** (card, row or item details) | Sends `Implement backlog item B12` to the current agent. The host claims the item and attaches its details, comments, history, relationships and earlier completions; an active agent gets it as follow-up work. |
| **Send to agent**                         | Contacts a live agent explicitly.                                                                                                                                                                                |
| **Request new agent**                     | Asks the current agent to delegate through the normal launch and permission flow, with the same item context.                                                                                                    |
| **View activity**                         | Shows progress; acceptance of a request is not completion.                                                                                                                                                       |

Missing goals or reasons, unfinished dependencies, existing claims and unsent comment drafts are explained before Implement starts. If dispatch fails later, the receipt records it and keeps the claim, because work may already have begun: check the item and agent activity before releasing it. Agent permission dialogs stay in the terminal. Switching sessions rejects stale commands; closing the browser leaves running work intact.

### Audit and comments

Every change to an item is recorded with its actor (an agent session or you) and surface (`tool`, `web`, `command`): creation, field edits, state changes, notes, links and dependencies, with before and after values. **Add comment** in item details adds a comment with a stable id. Audit rows are kept in the database for 14 days and in the [history archive](configuration.md#runtime-storage) until 30 days old; the **Audit** tab and the HTML export read both.

### Exports

| Command           | Writes                                                                          |
| ----------------- | ------------------------------------------------------------------------------- |
| `/backlog html`   | Read-only offline snapshot `.octocode/agent/backlog.html` (no docs or diagrams) |
| `/backlog export` | Markdown snapshot `.octocode/agent/backlog.md`                                  |

Both refuse to write, naming the item and field, when text they would carry looks like a secret. Other backlog commands: `/backlog tui` (terminal board), `/backlog add <title>`, `/backlog <id> <state>`, `/backlog <id> close`, `/backlog do <id>`.

After a database upgrade, older builds can still read the backlog but their writes fail; upgrade every process sharing the database before editing backlogs.

## Notifications and sound

**Enable notifications** in the **⋯** menu asks the browser for permission (the page never asks on load). Once allowed, an OS notification appears once per event while the window is hidden or unfocused:

| Event                        | Notes                                                   |
| ---------------------------- | ------------------------------------------------------- |
| Approval or question waiting | Includes a subagent's question                          |
| Turn finished                | The run ended without an error or abort                 |
| Subagent or task finished    |                                                         |
| Failure                      | A turn that ended in error, or a failed subagent result |

History present when the page connects, reconnects and re-renders raise nothing. A click focuses the window and opens Activity or Agents for that session. If permission is denied or the browser has no notifications, the button says so and stays disabled. The **Sound** toggle plays a chime made in the page; it is stored as `web.sound` in the global settings, because each launch has an empty browser profile.

The notices the terminal shows (a memory pass's summary, a cache warming cost, a hook diagnostic, a model that has been silent for 20 seconds) also reach the page while it is open: each appears as a toast at the bottom of any view (an error stays until you dismiss it) and as a **Notice** or **Warning** line in Activity. They are not saved with the session, so a reload shows only those from this run of the session that Activity still holds, without toasting them again. An identical notice repeated within 10 seconds appears once.

## Docs tab

The board's **Docs** tab (`#docs`) lists every Markdown file under the workspace's `.octocode/` folder (symbolic links skipped): RFCs, research, plans, reviews, the exported `backlog.md` and, when temporary files are enabled, handoffs under `.octocode/agent/temp/`. Each row shows the title (first heading), a kind from its top-level folder (`rfc`, `research`, `brainstorm`, `review`, `audit`, `plan`, `contract`, else `report`), the modified date, and `status` and `question` from flat front matter. Filter by kind, folder, title, path or status; `tmp/` appears only with **Include tmp/**, and `skills/` never. At most 1,000 documents are indexed; files over 512 KiB, dot-folders, `view/` and `node_modules/` are skipped.

In a **trusted project** the tab also lists the workspace's git-tracked `*.md` files under **Repository docs (git-tracked)**. An untracked file, a path outside the repository or a symbolic link is refused. In an untrusted project no repository documents are listed and the tab says why.

A document in a folder with several documents, such as an RFC with its appendices, lists them all above its text: choose one to read it. A link in an item to a file under `.octocode/agent/` opens that document here; a link to a folder lists that folder's documents.

RFCs and research are Docs kinds, and needing attention is a board filter. Older links open the page that covers them:

| Old link                                    | Opens                                                       |
| ------------------------------------------- | ----------------------------------------------------------- |
| `#rfc`                                      | `#docs?kind=rfc`                                            |
| `#research`                                 | `#docs?kind=research`                                       |
| `#rfc?id=<report>&file=<name>.md`           | That document in Docs                                       |
| `#rfc?id=<report>`, `#research?id=<report>` | Docs filtered to that report's folder                       |
| `#attention`                                | `#board?attention=1`, the board with **Needs attention** on |
| `#commands`                                 | **Terminal commands** (no tab; open it from `⌘K`)           |

On a workspace page without a session, the tabs are the board views, **Docs**, **Audit** and **Settings**; agent views need a running session.

Documents render through a safe Markdown renderer. A backlog id such as `B52` links to its board item when it exists (not inside code or links). A ` ```mermaid ` block renders as a diagram with a type label, a source toggle and copy; the renderer loads only when a document with a diagram opens, from the host with no network source, and a diagram that fails to draw keeps its source visible with the first error line.
