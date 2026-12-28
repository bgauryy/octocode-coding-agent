# Backlog and archive

Two stores outlive a single conversation. The **backlog** holds durable work: what to do, who holds it, what finished and how it was checked. The **archive** holds history: earlier sessions, compaction summaries and diagnostics about how a session ran. Agents reach them through the native tools `backlog`, `backlogPlan` and `archive`; you reach the backlog through `/backlog`, the `/web` board and `octocode backlog`.

## Backlog

### How an agent works an item

```mermaid
flowchart TD
  L["backlogPlan list / backlog get: find and read items"] --> B{"Item state"}
  B -->|"backlog (proposed)"| T["Triage: edit to todo, or leave for the user"]
  B -->|todo| C["backlog claim (why and goal must exist)"]
  T --> C
  B -->|"ongoing, holder ended: stale"| TK["Take over, noting the findings"]
  TK --> C
  C --> W["Work: step results and notes as progress"]
  W -->|"more than one session's work"| H["Hand to a child: agent task item, or message item to a running child"]
  H --> W
  W --> D{"backlog done"}
  D -->|"held children, jobs, timers, wider reservations, worktree"| R["Refused: release what it names"]
  R --> D
  D -->|"checks and hooks pass"| F["done with completion and receipt"]
  F -->|"important item"| Q["QA review in the background"]
  Q -->|"finds a problem"| M["Message to the session"]
  W -->|"work dropped"| X["close: obsolete, duplicate, wont_do"]
  W -->|"session ends"| Y["Own ongoing items return to todo; stale claims after 24 h"]
```

| Step     | Tool call                                                                   | Detail                                                                                                                                                                                     |
| -------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Find     | `backlogPlan` `list` (filters, `blocked`, `touchingPaths`), `backlog` `get` | [versus `backlogPlan`](#backlog-versus-backlogplan)                                                                                                                                        |
| Claim    | `backlog` `claim`                                                           | Claim before delegating or long work; `done` needs no claim; others' live claims take notes only. [Claims and stale claims](#claims-and-stale-claims)                                      |
| Progress | `backlog` `step`, `note`                                                    | [Steps](#steps-tasks)                                                                                                                                                                      |
| Delegate | `agent` with `item`, or `message` with `item`                               | The child updates only its item. [Children and the board](#children-notifications-and-the-board) and [handing an item to a running child](subagents.md#handing-an-item-to-a-running-child) |
| Finish   | `backlog` `done` or `close`                                                 | [Completion](#completion-and-receipts) and [the `done` check](#the-done-check-and-the-state-change-line)                                                                                   |
| Release  | session end, `/new`, resume, fork                                           | [States and lifecycle](#states-and-lifecycle)                                                                                                                                              |

Every state change adds one dim line to the transcript and the web activity; it never reaches the model.

### Items

An item is a numbered record (`B12`; numbers are per repository and never reused, even after the newest item is deleted). It carries:

| Field                               | Meaning                                                                                                                                                                                                       |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `title`, `goal`, `why`              | One-line summary, the checkable Definition of Done, why it matters. An agent's `add` needs `goal` and `why`; a person may jot a bare title. Claiming or finishing an item needs both.                         |
| `type`                              | `epic`, `feature` (default), `bug`, `research`.                                                                                                                                                               |
| `parentId`                          | The epic the item belongs to. Depth is epic → item → step; an epic has no parent.                                                                                                                             |
| `dependsOn`                         | Prerequisite items; an item with an open prerequisite is _blocked_.                                                                                                                                           |
| `priority`                          | `p0` urgent … `p3` someday (default `p2`).                                                                                                                                                                    |
| `state`                             | See below.                                                                                                                                                                                                    |
| `paths`, `evidence`, `plan`, `tags` | Affected files, observations with their source (`path:line`, command), approach, labels.                                                                                                                      |
| `from`                              | The item this one was derived from.                                                                                                                                                                           |
| `links`                             | References with a relation `related`, `derived_from`, `evidence` or `output`; a target is a repository path, URL or item id, or a stored record (`sessions`, `messages`, `reports`, `memories`, `artifacts`). |
| `version`                           | Bumped on every change; a write that passes a stale `version` is refused, so a board holding an old copy never overwrites another session.                                                                    |

Items, notes, comments and completions are never deleted by age; there is no delete operation. A write that carries text that looks like a secret is refused. Every change is audited with its actor and surface (`tool`, `web`, `command`).

### States and lifecycle

| State     | Meaning                                                                                                                                                    |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `backlog` | Proposed, not accepted. A subagent's proposals always land here.                                                                                           |
| `todo`    | Accepted, unclaimed.                                                                                                                                       |
| `ongoing` | Claimed by one session (the assignee); the claim starts the cycle clock.                                                                                   |
| `done`    | Finished with a completion.                                                                                                                                |
| `closed`  | Ended without doing the work: stored as `done` with a close record and no completion. Kinds: `obsolete`, `duplicate` (with `of`, the original), `wont_do`. |

`closed` is a list filter and a display state, not an additional stored state: the stored states are `backlog`, `todo`, `ongoing` and `done`.

```mermaid
stateDiagram-v2
  [*] --> backlog: add (default)
  [*] --> todo: add state todo
  backlog --> todo: accept (edit state)
  backlog --> ongoing: claim
  todo --> ongoing: claim
  ongoing --> todo: release / holder exits
  ongoing --> backlog: release
  ongoing --> done: done + completion
  todo --> closed: close
  backlog --> closed: close
  ongoing --> closed: close
  done --> todo: reopen (note required)
  closed --> todo: reopen (note required)
  done --> [*]
  closed --> [*]
```

Rules enforced in the store:

- **Claim.** `claim` moves the item to `ongoing` for the caller. It is refused while another _live_ session holds it; there is no steal. Others may only add a note.
- **Release.** Moving an `ongoing` item to `todo` or `backlog` clears the claim. A session that ends gracefully returns its own ongoing items to `todo` (except those a child run is working on); resuming that session restores the ones nobody touched since.
- **Reopen.** From `done` or `closed` back to an open state needs a note. A closed item must be reopened (state `todo`, with a note) before it can be completed.
- **Done.** Needs a completion (below). Refused while the item has open steps or this session still holds resources made for it ([the `done` check](#the-done-check-and-the-state-change-line)), or while an isolated child's saved change for it is unmerged. Finish or drop the open steps before closing an item.
- **Epics.** An epic with items takes its state from them (no items keeps the stored state; all done is `done`; any ongoing is `ongoing`; any todo is `todo`; else `backlog`), so moving it directly is refused. Finish it with `backlog done` once its items are done or closed; with no completion given, the record names its items.
- **Subagents** update only the item their task names (see [children](#children-notifications-and-the-board)), add notes, never finish or close an item and never set `parentId` or `dependsOn`.

### Claims and stale claims

A claim names its holder session. A claim is _stale_ when the holder is no longer a live session, was not a parent of the viewer, and the item is still `ongoing`; the board and lists mark it `(stale: holder ended)` and the digest offers it for takeover ("Take over a claim marked stale, with its findings"). A stale claim with no child run working on the item and idle for 15 minutes (`RELEASE_AFTER_MS`) is returned to `todo` by the next session start; one still inside the window, or with a child running, is only flagged. The web board's **Needs attention** filter shows stale claims and any open item untouched for 7 days ([web workspace](web-workspace.md#backlog-board)).

### Steps (tasks)

A step is a small checklist unit (`T12`): `goal`, optional `reason`, state `todo`, `ongoing`, `done` or `dropped`, an order, an assignee while ongoing and a `result` written when it closes. A step belongs to one item or to one session (session steps can be promoted to an item). Steps have no triage or completion record. A holder may have only one ongoing step per owner. Open steps block `done` and `close`.

Steps are created and dropped on the board (`/backlog`, `/web backlogs`); the agent finishes one with `backlog` `op: step`, `id: "T12"` and `note` (the result and check evidence). A dropped step must be reopened on the board first. Finishing a step leaves its item open.

### Completion and receipts

`backlog` `op: done` takes `completion`:

| Field          | Meaning                                                                                                                                                          |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `summary`      | What changed (required).                                                                                                                                         |
| `verification` | Required: a sentence ("passed …", "n/a …"), or an object `{status, summary}` with `status` one of `passed`, `failed`, `not_run`, `not_applicable`, `not_stated`. |
| `files`        | Paths, each stored with role `changed` unless given as objects (`changed`, `reviewed`, `produced`).                                                              |
| `lesson`       | Optional takeaway.                                                                                                                                               |
| `receipt`      | A shell receipt id, or `latest`, from a `bash` call run with `verify: true`. A receipt from another session is refused.                                          |
| `operationKey` | Retry key: a retry with the same key and content replays; different content under the same key is refused.                                                       |
| `replaces`     | On a done item, the completion id to correct; omitted means the latest.                                                                                          |

A receipt records the command, state, exit code and whether it is _stale_ (a later edit or another process moved the workspace on). The item shows **Recorded check** (exit 0, nothing changed since), **Reported** (no receipt or a nonzero exit), **Skipped** (QA did not run), **QA owed** or **Stale**. A zero exit proves the command succeeded, not that the goal is met.

Before the write, `done` runs, in order: the held-resource check, the unmerged-change check, the `TaskCompleted` hooks (see [hooks](hooks.md)) and the [QA review](#qa-review); the open-step check runs inside the write itself. `backlog.qa` (`important` default, `all`, `off`) picks which items a small reviewer model checks: The review is advisory: `done` always completes, and the verdict and findings are recorded on the item and shown in the reply. When findings are open the reply says to file a follow-up or reopen the item. With no reviewer available the item completes with `qa: skipped` or `qa: owed`. Subagents do not run reviews; the coordinating session does.

### The `done` check and the state-change line

The `backlog` tool's `done` runs Octocode's own check first, in the process that writes, then the [`TaskCompleted`](hook-events.md) hooks. It refuses `done`, and names what to release, while this session still has any of these for the item:

| Held                                                                                                                    | Release it by                                                |
| ----------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| A running child started on the item, or on an item derived from it (a sub-item, or one that came from it, at any depth) | waiting for its report, or `coordinate` action `stop`        |
| A background bash job started for the item (`item` on the call)                                                         | letting it end, or stopping it                               |
| A timer whose note names the item (a request on the item's own state is not counted: the item ending wakes it)          | `notify` op `off`                                            |
| A reservation that reaches beyond the item's paths                                                                      | `coordinate` action `unlock`                                 |
| An isolated worktree made for the item                                                                                  | `coordinate` action `merge`, or the user's `/agents discard` |

Reservations inside the item's own paths do not hold it up: `done` releases them and says so, except one that another of your ongoing items also needs.

Closing an item as `obsolete`, `duplicate` or `wont_do` requires its steps to be finished or dropped. The resource checks for marking an item done do not apply to this action. Each process checks only its own resources: a child marking its own item done is not held by its parent's children, jobs or reservations, and the paths its parent reserved for it do not count (the parent releases them when the run ends). Changes from the web board, `/backlog` or another process are not checked.

State changes (claim, release, done, close, reopen, a state edit), from the tool, the web board or `/backlog`, add nothing to the transcript; the board and the backlog tool show the current state.

### QA review

When an agent marks an important item done, a small reviewer model checks the work: it gets the item's goal, the completion summary, the verification, the reported files and their diff, and runs read-only with the `octocode-code-review` skill. A verdict never blocks a completion, so the agent does not wait for it:

| Situation                                    | When the review runs                                                                                |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Interactive session, any item but a p0       | In the background, at most three at once. `done` returns at once with `qa: owed` on the completion. |
| p0 item                                      | Before `done` returns: an urgent fix is likely to ship right away.                                  |
| Print and JSON runs (they end by themselves) | Before `done` returns.                                                                              |
| No connected small model with a known price  | Never. `done` returns at once and says that no independent review ran (`qa: skipped`).              |

A background review judges the files as they were at `done`, so work that continues in the same tree is not blamed on the item. A Ready verdict is only recorded on the item. Any other verdict also reaches the session as a message, which starts a turn when the session is idle. If the item was reopened, finished again or given another goal meanwhile, the verdict is not recorded on it, but a problem is still reported.

A review that started and has no verdict stays owed, for example because you quit while it ran. When a configured reviewer fails to start or times out, the item records a `qa.unavailable` event (`item`, `cause`; one per item version) that hooks, the web view and `wait` with `on` can follow. The owed reviews run by themselves, oldest first and at most five per start, the next time a reviewer starts for a later `done`; any verdict is recorded on the item and does not reopen it. A review whose reviewer answers off its format or schema twice is owed the same way, and the `qa.unavailable` cause then carries the rejection reason and where in the answer it failed (shortened).

The `backlog.qa` setting chooses the items. With `important`, a `size: "quick"` item that changed only documentation is not reviewed either. A completion that did not pass its check, or that says the goal is not met, is reviewed whatever its priority unless the setting is `off`.

| Value                 | Reviewed                                                                     |
| --------------------- | ---------------------------------------------------------------------------- |
| `important` (default) | p0 and p1 features and bugs; never research items, epics, or p2 and p3 items |
| `all`                 | every item except epics                                                      |
| `off`                 | none                                                                         |

| Verdict                 | Result                                                                                                                  |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Ready                   | The item completes, with the verdict, model and cost noted on it.                                                       |
| Changes required        | The item completes; the findings are recorded and told to the agent, so it can fix them, file a follow-up or reopen it. |
| Verification incomplete | The item completes with the missing checks recorded in the findings, like Changes required.                             |

Each review is a small-model run; its cost is in the note and counts toward the session's spend. Subagents do not run reviews: the session that coordinates them does, when it completes the item. The gate sits in the `backlog` tool, not in the interface, so headless runs review too.

### `backlog` versus `backlogPlan`

`backlog` works the one item you hold; `backlogPlan` plans and triages. Both are active in the main session. A subagent declares `backlog` only when its task names an item; it does not declare `backlogPlan`, and a read-only role that may list items reports follow-ups to its coordinator instead.

| Tool          | `op`    | Does                                                                             |
| ------------- | ------- | -------------------------------------------------------------------------------- |
| `backlog`     | `get`   | Read `id`, or several with `ids`; `limit`, `offset`, `changes` page the history. |
|               | `claim` | Start: `id`, plus `why` and `goal` if unset.                                     |
|               | `note`  | Record progress on an item.                                                      |
|               | `step`  | Finish step `T…` with a result `note`.                                           |
|               | `done`  | Finish the item with `completion`.                                               |
|               | `close` | End an unneeded item with `close: {kind, text, of?}`.                            |
| `backlogPlan` | `add`   | Propose items, or record finished small work: `items: [{title, goal, why, …}]`.  |
|               | `edit`  | Change fields: `items: [{id, version?, …}]`.                                     |
|               | `list`  | Find items.                                                                      |
|               | `stat`  | Counts by state, priority and type.                                              |

Both tools take `version` (refused if stale) and a `reason` (the purpose of the call, never the item's `why`). Details:

- `backlog` also accepts `items`, a batch of entries each carrying its own op fields; entries run in order. An old-shape call (`list`, `add`, `update`) is refused with the tool and op to use instead. `backlog` writes run alone in their message.
- `backlogPlan` `add` and `edit` entries take `title`, `goal`, `why`, `type`, `parentId`, `dependsOn`, `paths`, `evidence`, `plan`, `priority`, `tags`, `from`, `links`, `state` (`backlog`, `todo`, `ongoing`) and `note`; `edit` adds `id` and `version`. In `parentId` and `dependsOn`, an earlier entry's title in the same batch stands for its id. A refused entry does not stop the rest. An `add` entry with a `completion` records small work that is already finished: the item is added as `size: "quick"` and finished in the same call, by the same checks, hooks and review rule as `done`. If they refuse it, the item stays `todo` and the reply says why. Otherwise `backlogPlan` does not finish items: `edit` refuses `completion`, and both refuse `close`.
- `list` filters: `states` (`backlog`, `todo`, `ongoing`, `done`, `closed`; default the first three), `query` (item text, paths, evidence, notes, comments, completions, or a whole tag), `ids`, `inTitle`, `ofType`, `underEpic`, `dependingOn`, `touchingPaths`, `priorityAtLeast`, `anyTag`, `derivedFrom`, `blocked`, `since` (ISO time or age such as `2h`, `7d`), `sort` (`board`, `updated`, `created`), `limit` (up to 200; without `states`, `ids` or `limit`, 15 open items), `offset`. A reply ends with a _Next_ line to continue.

Text search first looks for every query word within the selected repository and filters. If none match, it ranks items containing any of the words. Text queries include completed and closed work unless `states` narrows the search; path-only queries default to open work. Use `touchingPaths` for related files and directories, then follow the returned Next call for further matches.

### Per-repository storage

The backlog lives in the database package (`packages/db`): the `backlog` table with `backlog_notes`, `backlog_comments`, `backlog_links`, `backlog_completions`, `backlog_tasks` and `backlog_audits`, written through `db/src/queries/backlog*.ts`. Each repository has its own file, `<agent state>/workspaces/<key>.db`, shared by its linked worktrees (the number counters live there too); a repository's board is never mixed with another's. See [configuration](configuration.md#runtime-storage) for the paths, `OCTOCODE_AGENT_DB` and the first-run move out of `workspaces.db`. After a schema upgrade older builds can read but not write the backlog: upgrade every process that shares the database.

Retention: items, notes, comments and completions are never deleted by age. Audit rows older than `retention.archiveAfterDays` (default 14) move to gzip files in the [history archive](#retention); archived rows older than `retention.days` (default 30) are dropped. Settings: [settings](settings.md).

### The board and commands

`/backlog` (or `/web backlogs`) opens the board: columns Backlog, To do, In progress, QA (items whose done is under review) and Done, plus Backlog (queue), Table, Tree (epic → item → step) and Attention views, search and filters, drag-and-drop, item sheets, audit, comments, **Implement** and exports. All of it is documented in [web workspace](web-workspace.md#backlog-board). A drop on **In progress** checks goal and why and claims as you; **Done** opens the completion editor; reopening needs a note; an epic does not move.

Commands: `/backlog tui` (terminal board), `/backlog add <title>`, `/backlog <id> <backlog|todo|ongoing|done>`, `/backlog <id> close`, `/backlog do <id>`, `/backlog export` (`.octocode/agent/backlog.md`), `/backlog html` (`.octocode/agent/backlog.html`). See [commands](commands.md). From a shell, `octocode backlog get|list|export|groom|graph` reads without changing anything; this is how a subagent without a board tool reads items.

### Children, notifications and the board

- **Delegation.** `agent` with `item: B12` makes the parent claim the item (a claimable `todo`/`backlog` item with goal and why and no open prerequisite; epics, items held elsewhere or finished are refused) and lets the child update only that item. The child's report is noted on the item. The child reports results; the parent reviews, merges isolated changes and marks it done. A queued child (`after`) starts when the item it waits for is done.
- **Digest.** A fresh session gets a short notice: open counts, the items it holds or whose holder ended, and the most urgent open titles, ready ones first.
- **Change feed.** While a session works, other writers' changes to items it holds are read from the audit log. A held item closed, finished, released or reassigned elsewhere is delivered right after the current tool result; the rest wait for the next user turn. A session's own writes are never echoed.
- **Peer wakes.** A finished prerequisite wakes the holders of its dependents; an overlapping claim on the same paths wakes the holder (`subagents.peerOverlapWake`, default on). At most one wake per item per 5 minutes; other changes are FYI lines.
- **Footer and board.** Every state change adds a dim transcript line and repaints the footer counts of every attached session of that repository.

### Related-agent pings

An agent hears of backlog changes to items related to the ones it holds or waits on, without polling. When a prerequisite of an item you hold is done or closed, or an item you wait on ends, you are woken. When another agent claims an item whose paths overlap the paths of an item you hold, or paths you reserve, you are woken once for that pair. Other changes (an epic sibling claimed or finished, a note on an item you wait on) join your next turn as a short line. A change is never reported to the agent that made it, and the same item wakes a session at most once in five minutes.

`subagents.peerOverlapWake` (default `true`) controls the overlap wake; with `false` an overlapping claim is only a line at your next turn.

```json
{ "subagents": { "peerOverlapWake": false } }
```

### Grooming

`octocode backlog groom` prints the checks that need no model and only what they flag: claims to release, claims whose holder ended, epics whose items are all finished, items whose every path is gone, likely duplicate titles (title word overlap of at least 60%), blocked items and idle ones (untouched `backlog` 14 days, `todo` 21, `ongoing` 3). A model then judges only those rows: reassign, close with a kind, reprioritize. Only the main session grooms and writes the changes; a subagent checks a delegated batch read-only. The core `octocode-backlog` skill carries the full procedure ([skills](skills.md)).

## Archive

### What is stored

| Data                                                                                                | Where                                                                            |
| --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Session transcripts (messages, tool calls and results, branches, child reports, compaction entries) | JSONL files, by default `.octocode/agent/sessions/`; the record of every session |
| Mirror of transcripts and compaction summaries                                                      | `<agent state>/transcripts.db`, a derived index rebuilt from the JSONL files     |
| Compaction detail (the full messages a compaction replaced)                                         | `.octocode/agent/session-data/<session>/archive/` (Markdown segments)            |
| Search index over archive passages                                                                  | `<agent state>/archive-index.db`, disposable, rebuilt in the background          |
| Agent records and lifecycle events                                                                  | The repository's workspace file                                                  |
| Aged history rows (backlog audits, configuration audits, workspace commands)                        | Gzip JSONL files per family and UTC month in `<octocode home>/archive/`          |

See [configuration](configuration.md#runtime-storage) for the full table and [how it works](how-it-works.md) for what compaction replaces.

### How an agent reads history

```mermaid
flowchart LR
  Q["Need an earlier decision, summary or diagnostic"] --> A["archive list / search"]
  A -->|"hit anchor or id"| G["archive get: the full record"]
  A -->|"source: profile or terminal"| P["Context, cache, latency, or terminal diagnostics"]
  Q -->|"a durable fact, preference or lesson"| MEM["memory tool: notes, not history"]
```

`archive` is read-only history: sessions, compaction summaries, agent records, lifecycle events and profile data; the sources and ids are in [the `archive` tool](#the-archive-tool). Saved notes, scopes and the `memory` tool are in [memory](memory.md).

### The `archive` tool

Call it when the answer is in earlier history, not in the code. Every call needs `reason` (why history is needed). `op` is `list` (newest first), `search` or `get` (a full record by `id`, or a `file`). `source` picks the collection; default `all`.

| `source`      | Reads                                                                                                                                                                                                       |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `all`         | Overview: a few records of each source (5 per source; up to 50 with `limit`).                                                                                                                               |
| `sessions`    | Sessions in scope, session history and transcripts (calls, results, tool-call ids).                                                                                                                         |
| `compactions` | Compaction summaries.                                                                                                                                                                                       |
| `agents`      | Agent records of the repository.                                                                                                                                                                            |
| `events`      | Agent lifecycle events; main session only. Filter with `agentId`, `eventType`, `since`, `until`.                                                                                                            |
| `profile`     | Context, cache and latency profile of a stored session: findings by cost and every agent (`sessionId`, default current); `agentId` lists that agent's requests; with `request` one request's prompt layers. |
| `terminal`    | UI-lag diagnostics of the terminal renderer; main session only, and only where a terminal renderer runs (not print, RPC or web). Pair with the `octocode-debugging` skill.                                  |

Search fields: `query` (case-insensitive regular expression) or `keywords` (ranked topic words), `sessionId` (one session; `current` is this one), `file` (a history file or folder; relative paths start in this session's archive folder, absolute paths must be readable history) with `line` to read from, `errors: true` (tool errors from full transcripts, grouped, with rates by tool, model and day; main session only), `since` (ISO time), `limit` (1–50, default 10), and `cursor`. A reply with more results ends with a continuation line; send that `cursor` to go on. A hit's anchor (`archive:<session>/<segment>/<entry>` or `transcript:…`) is a `get` id; record ids are `session:<id>`, `compaction:<session>:<entry>`, `event:<id>` and `agent:<name>`.

Scope: a session reads its own history, the sessions it was forked from and its parent's, and other sessions of the same repository without asking; another repository's history asks first. A subagent reads history, summaries and its own request profile, but not events or errors. Memories have their own `memory` tool: an `archive` call that names them is refused with the `memory` call to make. The newest records of the running session reach the database a moment after its file; a read waits briefly for them and says when they may be missing.

### Retention

Settings are global (a project file cannot set them): `retention.days` (30; output, logs, session data, compaction detail copies, database history), `retention.sessionDays` (90; transcripts, with their session data and rows; the current and running sessions are kept) and `retention.archiveAfterDays` (14, minimum 1). `0` keeps a class forever. Environment: `OCTOCODE_CLEANUP_DAYS`, `OCTOCODE_SESSION_RETENTION_DAYS`. Details in [settings](settings.md) and [configuration](configuration.md#runtime-storage).

- A housekeeping pass moves aged backlog audits, configuration audits and workspace commands into the monthly gzip files, writing each batch before deleting it, and drops archived rows older than `days`. Agent runs and events older than `days` are dropped with no archive (each workspace keeps its newest event). Backlog items are not touched.
- A compaction's detail copy expires after `days`; the summary stays, and the record then reads `Detail: expired`. A detail file is deleted only after the transcript is indexed.
- `/purge workspace` removes the workspace's transcripts, session data, scratch and their rows.

### Resume

`octocode --continue` opens the latest session of the folder; `/resume` or `octocode --resume` picks one; `octocode --resume <id>` opens a specific session. `/resume B346` lists sessions that held or hold that backlog item (`/resume all B346` searches every repository). Resuming reads the JSONL file; if the database is unavailable after a write, Octocode reports the pending mirror and retries on the next open or write. A resumed session restores the backlog claims its exit released, if nobody touched them since. See [how-to](how-to.md#resume-a-session-or-find-the-one-that-worked-on-a-backlog-item).

### Task callback prompts

A step can carry ordered prompts before and after its work. Store them on the step when planning:

```json
{
	"op": "add",
	"items": [
		{
			"title": "Update parsing",
			"goal": "The parser accepts the new format",
			"why": "Support the requested input",
			"steps": [
				{
					"goal": "Implement and verify parsing",
					"callbacks": {
						"before": ["Read the format specification"],
						"after": ["Run the parser checks", "Review the resulting diff"]
					}
				}
			]
		}
	]
}
```

The owning agent starts the step with `backlog` using `op: "step"`, its task ID and `stage: "start"`. It executes each returned prompt and acknowledges it with `callback: {phase, index}`, `note` containing the result and checks, and the task version it read. It reports the work with `stage: "done"` (the default), then executes the after prompts in order. These prompts run in the existing session, with its tools and permissions.

Reading a task by its `T` ID shows the next unfinished prompt and its version. The board shows completed and total prompts for each phase. After you report the work, the task stores its result as `done` and still counts as in progress until you acknowledge its last prompt. Receipts stay with the task through restarts and handoffs. An item cannot close while a task has an unfinished callback. Callback acknowledgements record reported execution; after an interruption, check any external effect before resuming an unacknowledged prompt. Dropping a task stops its prompts; reopening it clears its receipts for another attempt. Configure or replace the prompt lists while the task is unstarted and todo.

These step prompts are separate from the `TaskCompleted` user hook, which checks the backlog tool before it completes or closes an item.
