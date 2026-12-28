# Permissions

Octocode decides, for every action an agent takes, whether to allow it, ask you, or refuse. This is a guard against mistakes, not an operating-system sandbox: modes never change the process's filesystem or network privileges. The optional [shell sandbox](sandbox.md) (`sandbox.mode`, off by default) adds one around the agent's shell commands.

```mermaid
flowchart LR
    A["Agent action"] --> I{"Invariant refuses?<br/>(reservations, Octocode home,<br/>read-only role, hook deny, ...)"}
    I -->|yes| R["Refused in every mode"]
    I -->|no| M{"Mode table<br/>for the action class"}
    M -->|allows| OK["Runs, recorded"]
    M -->|asks| D["Dialog<br/>(refused when nobody can answer)"]
    D -->|allowed| OK
    D -->|denied| R
```

Later checks, in order: read-only and isolated-tree refusals, the state-folder refusal, shell and file classification, provenance, Claude-compatible rules, hook asks, network and browser checks, session grants, the dialog. `/permissions log` shows every recorded decision.

## Modes

| Mode             | Meaning                                                                                       | How to start it                                                       |
| ---------------- | --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `manual`         | Asks for almost everything                                                                    | `OCTOCODE_PERMISSION=manual` or `--permission-mode manual`            |
| `workspace`      | Allows work inside the repository, asks for the rest                                          | `OCTOCODE_PERMISSION=workspace` or `--permission-mode workspace`      |
| `full` (default) | No routine asks; a few classes still ask, and so do reads of another tool's credential store  | default; `/permissions full`                                          |
| `bypass`         | Allows every class and ask reason, including those `full` asks about; invariants still refuse | `--dangerously-skip-permissions` or `OCTOCODE_PERMISSION=bypass` only |

The footer names the mode, marked by how much runs without asking: `⏸ permission: manual`, `permission: workspace` (no mark), `⏵⏵ permission: full` and `⏵⏵⏵ permission: bypass`, followed by the key that cycles full, workspace and manual (`shift+tab`).

An invalid `OCTOCODE_PERMISSION` starts in `manual` and says so once (a notice in the terminal, a stderr line in a run with no UI). In a session: `/permissions manual|workspace|full`; `/permissions` shows the state; `/permissions grants` lists session grants, `/permissions grants clear` removes them, `/permissions grants clear messages` removes only external-message grants; `/permissions log` shows decisions; `/permissions plan` and `/permissions plan off` enter and leave [plan mode](#plan-mode).

| Action class                                                                                                                                                                                                                                                                                                                                                                                                                   | `manual` | `workspace` | `full` |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------- | ----------- | ------ |
| Reads outside the workspace (`read.outside`), file changes in the repository (`file.workspace`), shell commands (`shell`), web requests (`web`), browser actions (`browser`), MCP tool calls (`mcp.write`), starting a subagent (`agent.spawn`)                                                                                                                                                                                | asks     | allows      | allows |
| File changes outside the workspace (`file.outside`), destructive shell commands (`shell.destructive`), publishing or persistence (`shell.publish`, [below](#catastrophic-and-publishing-commands)), taking control of the browser (`browser.control`), private or local addresses (`net.private`), uploads from outside the workspace (`upload.outside`), destructive MCP tools (`mcp.destructive`)                            | asks     | asks        | allows |
| A message from another process (`message.external`, [below](#external-messages))                                                                                                                                                                                                                                                                                                                                               | asks     | asks        | allows |
| Shell commands that wipe a protected folder or a disk (`shell.catastrophic`, [below](#catastrophic-and-publishing-commands)), browser cookie access (`browser.cookies`), desktop control (`desktop.control`, and `desktop.sensitive` for its clipboard, kill, recording and replay tools; [below](#desktop-control)), landing commits on the default branch of the main checkout (`worktree.merge`, [below](#worktree-merges)) | asks     | asks        | asks   |

Raw browser CDP commands, including `cdp` steps inside a `run` plan, ask for `browser.cookies`: they can execute arbitrary browser code or access cookies. This includes apparently harmless CDP reads; the permission gate does not inspect programs to guess their effects. Dismissing the dialog stops the whole call before any plan step runs. Ordinary typed DOM actions, extraction, snapshots and protocol/schema discovery keep their existing permissions. One cookie-access approval can cover the session; profiles cannot grant it.

Also asking in every mode, `full` included, and refused where nobody can be asked: hook asks, source-policy asks, an agent's save of a global or pinned memory, text from outside the workspace written into an instruction file, or somewhere that could be one ([below](#provenance)), and a read of another coding agent's credential store ([below](#credential-files)). Provenance hits, credential-file reads and the peer-session git ask ask only in `manual` and `workspace`; in `full` they run and are recorded, except a provenance hit on a destructive shell or MCP call, a write outside the workspace, an upload, an external message or a memory save (its note reaches every later session), which asks in `full` too.

### Start mode, `bypass` and mode changes

```mermaid
flowchart LR
    S["Process start:<br/>flag or OCTOCODE_PERMISSION, else full"] --> B["bypass"]
    S --> N["manual / workspace / full"]
    N <-->|"/permissions"| N
    B -->|"/permissions: leaving is final"| N
```

- `/new`, `/resume`, `/fork` and `/reload` keep the stricter of the current and start mode. With nothing exported, the mode you chose stays; with `OCTOCODE_PERMISSION` or `--permission-mode` set, a wider choice goes back to it and a notice says so. Session grants clear on every start. A subagent starts once, in its parent's mode at that moment.
- `/permissions` and the editor shortcut never switch into `bypass`, and a session that leaves it cannot return. Use it only where nothing outside the run is at stake (a disposable container). Under `bypass` a worktree merge still needs its [readiness check](#worktree-merges), is announced in the transcript and terminal, and its audit entry says `via: bypass`, as does every call only `bypass` allows. The startup line, the mode summary and `/status` say so, and `sessionApiTurnPermission` does not hold it.
- A change that makes something ask where it was allowed clears session grants and stops every running subagent (stop reports name the reason). Interactive sessions first name the running subagents and ask; declining keeps the mode. Without a UI the change applies at once. Widening never asks.
- In `manual` or `workspace`, an approval dialog for a call `full` would run unasked also offers **Allow all for this session**: it allows the call and switches the session to `full`, exactly as `/permissions full` does. The footer chip and the `/permissions log` show the change, `/permissions` switches back. It is not offered when you started with `--permission-mode` (or the environment variable) set below `full`, since that start mode bounds the whole session. It is also not offered for what `full` still asks about (always-ask classes, hook and source-policy asks, credential-store reads, the agent's configuration changes), for destructive or private-address calls no session grant covers, in a subagent, or while a session-API turn ceiling holds the session. ACP clients are never offered it.

### Always refused or asked, whatever the mode

| Rule                     | Behavior                                                                                          |
| ------------------------ | ------------------------------------------------------------------------------------------------- |
| Cloud metadata addresses | `169.254.169.254`, `fd00:ec2::254`, `168.63.129.16` (or a name resolving to one): refused         |
| Credential store reads   | Ask in `manual`/`workspace`; run and recorded in `full`. Writes refused in every mode             |
| Other agents' stores     | Reads ask in every mode, `full` included; once per store with the session answer                  |
| Browser cookies          | Ask in every mode; dialog offers "Allow all browser cookie access for this session"               |
| Destructive shell        | Asks outside `full`; always takes a restore point. Applies to `!` commands you type               |
| Catastrophic shell       | Asks in `full` too, each time; only `bypass` or your own `PermissionRequest` hook runs it unasked |
| Octocode state folder    | Known writes into Octocode's state and credential files are refused (list below)                  |
| MEMORY.md files          | `file` and known shell writes refuse the global and workspace files; `memory` writes them         |
| Reservations             | Another agent's reserved paths are refused ([below](#reservations-and-the-shell))                 |
| Provider keys            | `bash` starts without them; `bash.inheritProviderKeys` (global settings) keeps them               |

- Octocode state folder: writes into the Octocode home, the agent directory, the global agent state, the agents-communication folder and a workspace's `.octocode/agent/` state, and to the `auth.json`, `mcp-auth.json`, `models.json` and `settings.json` of `~/.octocode` and Pi's folders, are refused for `file` and for the writes a shell command names, under every spelling the file system treats as the same name (letter case, NFKC, `ſ`, `ß`, the Kelvin sign). An isolated subagent's own worktree is the one exception.
- Credential store: Octocode's and Pi's `auth.json`, `mcp-auth.json`, OS keychain print commands and `octocode auth print-api-key`/`print-bearer-token`, read through `bash`, `powershell` or an MCP tool naming the file. A computed path is not seen.
- Other agents' stores: Claude Code, Codex, OpenCode and the Copilot CLI ([below](#credential-files)).
- Destructive shell: wiping `/`, home or a system folder, `git reset --hard`, `git clean -f`, `git checkout .`, `git restore .`, forced `git push`, `rm -r` at or above the checkout root, changes under `~/.ssh`.
- Tool output reaches the model unredacted; add a `tool_result` [hook](hooks.md) to redact.
- `workspace` mode does not defend against code an agent hides (`python -c`, `node -e`, computed options, programs a git line names): use `manual` to review every command. Shell write detection reports inline interpreter code (`python3 -c`, `python3 - <<EOF`, `node -e`, `perl -e`, `ruby -e`, `php -r`, `lua -e`) as an unnamed change in the command's directory: write checks, receipts and command ordering count it, and plan mode and peer reservations refuse it. Read-only roles run it (the script often only parses output) and still check its redirections; edit files with the `file` tool, which keeps restore points.
- A `notify` command (`on` `check.result`) runs unattended, so setting it is decided as the `bash` call it is. Claude rules see two operations, `notify` and `Bash`: a deny or ask on either applies, an allow needs both.

### Project trust

A session starts only in a folder you trusted; the layers here apply after trust and never decide it. Octocode asks once per folder; `/trust` and `octocode trust` list, add and remove decisions; trusting a folder trusts its future contents. `octocode trust add`/`remove` refuse from a session's shell. See [Trust](configuration.md#trust) for `--trust`, worktrees and subagents.

## Security review

Trust lets a folder's configuration load; the security review decides each hook, MCP server and skill that Octocode did not ship. Such an item stays off until you have checked its report and approved its exact content. Octocode's own skills and MCP server always load, and a session never waits for a decision.

```mermaid
flowchart TD
    L[A session loads a hook, MCP server or skill] --> S{Shipped with Octocode?}
    S -- yes --> ON[loads]
    S -- no --> D{Your decision for this exact content}
    D -- approved --> ON
    D -- "not checked, denied, or approved but changed since" --> OFF["off; counted in the start-up line and /security"]
```

| Rule            | Behavior                                                                                                                                                                                                                                                                                                                                                                                |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| States          | `not checked`, `approved`, `denied`; an approved item whose content changed shows `not checked · changed` and is off until you approve it again                                                                                                                                                                                                                                         |
| Start-up line   | Counts what is off and names the first three by kind and name: `1 item is off until you check it in /security: MCP server demo`                                                                                                                                                                                                                                                         |
| Changes         | The report of an item that changed since you approved it ends with what changed: files added or removed and the changed lines. Octocode keeps the approved files for this (text files up to 64 KB each, 512 KB per item); a binary or larger file is reported as changed without lines. Items approved before this was kept show no changed lines                                       |
| What is pinned  | A hook: its definition and the script files its command names. An MCP server: command, arguments, URL, variable/header names, and digests of configured `NODE_OPTIONS` and `PATH` values; other literal values and resolved environment values are not pinned. A skill: every file of its folder, including linked files (up to 500 files, 8 MB); linked directories cannot be approved |
| Rating          | `LOW` to `CRITICAL` from what the item can do and a static scan (download-and-run, decoded code, credential paths, edits to agent configuration, hidden characters, unpinned packages, plain HTTP). The report says what was checked; it never calls an item safe                                                                                                                       |
| Upgrade         | The first run with the review records the global hooks, MCP servers and skills already present as approved and prints one line; repository items are never recorded this way                                                                                                                                                                                                            |
| External models | A project's `externalModels` entry: kind, command, arguments and variable names. Always reviewed, whatever `security.enforce` says; global entries are yours and load as written                                                                                                                                                                                                        |
| Scope           | A repository's items are decided once for all its worktrees; global items once for every folder                                                                                                                                                                                                                                                                                         |
| Hooks           | Every handler Octocode did not ship (user, project, native, Claude, Codex and plugin hooks) is one item, identified by file, event, matcher and position; `/harness hooks` marks an unapproved one `not checked`. Approve, then `/reload`                                                                                                                                               |
| Plugins         | Plugin MCP servers are reviewed when the plugin is installed; plugin hooks are reviewed here                                                                                                                                                                                                                                                                                            |
| The agent       | Cannot approve: not through a tool, its shell, `--trust` or bypass mode                                                                                                                                                                                                                                                                                                                 |
| Store fault     | If the decisions cannot be read, items load and a warning says so                                                                                                                                                                                                                                                                                                                       |

| Setting            | Default                      | Does                                                                                                                                                      |
| ------------------ | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `security.enforce` | `["hooks", "mcp", "skills"]` | The kinds that stay off until approved. A kind left out is still rated and listed but loads unchecked. Global only: a project settings file cannot set it |

| Command                                              | Does                                                                                                                                                                                                 |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/security`                                          | Page: not checked, approved and denied items; Enter opens a report with Approve and Deny. Decisions made in one visit share one reload when you leave, so the tool list and prompt cache change once |
| `/security list [text]`, `show <id>`, `check`        | List items, show one report, or list what is not approved with ratings and findings                                                                                                                  |
| `/security approve <id>`, `deny <id>`, `forget <id>` | Record or remove a decision                                                                                                                                                                          |
| `/security approve --all [--kind hooks,mcp,skills]`  | Approve every waiting item at its current content, except `CRITICAL` items and items not read in full                                                                                                |
| `octocode security ...`                              | The same verbs without a session. `approve`, `deny` and `forget` refuse inside a session's shell                                                                                                     |

For a headless run, approve in a setup step on a checkout you trust, before the run: `octocode security approve --all`. Do not run it after checking out someone else's changes, which would approve their hooks and servers.

## External messages

A message another process sends a session through the [session API](session-api.md) (also `sendMessage` to a process name, and the API's `agents.tell`, `turn.abort`, `external.call`) is class `message.external`. `external.call list`, `status`, `messages.list` and the event stream only read and stay open (each call is recorded).

| Mode                                                                                  | A message                                                |
| ------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `full`                                                                                | Taken without a dialog; the turn runs in `full`, audited |
| `workspace`, `manual`, `full` with `sessionApiTurnPermission: "workspace"`, plan mode | Dialog showing sender, text and that it is external      |
| No UI                                                                                 | Refused                                                  |

`sessionApiTurnPermission` (`session` by default) set to `workspace` holds API-started turns, and messages that steer a running turn, to `workspace`: a `full` session then asks, and the turn's tools run under `workspace` until it settles. `sessionApi: false` and `/api off` stop the API.

Dialog choices: **Allow once**; **Allow messages from `<process>` for this session**; **Allow all external messages for this session**; **Deny**; **Deny messages from `<process>` for this session** (each later ask from it is refused silently until the session ends or `/permissions grants clear messages`; `full` still takes the message). Per-process choices appear only when the caller is confirmed: the receiver calls the named instance back on its registered socket with a nonce and the ticket the caller sent, and a pid copied from the registry is not enough. An unconfirmed caller gets only the other choices. Grants are keyed by the confirmed instance, last for the session, and do not pass to subagents.

Accepting a message widens nothing: tools in its turn follow the mode, and a message can never answer a dialog or approve a merge. The sender name is a claim: any program running as your user can name itself anything over the owner-only socket, and a same-user program that rewrites a session's files can pass as that session ([who can reach a session](session-api.md#who-can-reach-a-session)). In `full`, a permission request from an outbound external ACP agent gets its advertised `allow_once` without a prompt, audited as `agent.spawn`; elsewhere you choose, and with no one to ask it is cancelled. An always-allow option is never chosen for it.

## Worktree merges

`worktree.merge` is the `coordinate` tool's `merge` of a linked worktree's branch into the main checkout ([workflow](subagents.md#finishing-a-worktree)), or [the same landing through `bash`](#landing-through-the-shell). It asks in every mode but `bypass`, and is refused where nobody can be asked.

```mermaid
flowchart LR
    Req["merge request"] --> Chk{"Readiness check"}
    Chk -->|fails| Stop["Nothing merges; the reply names the next step"]
    Chk -->|passes| Ask["Dialog (not in bypass)"]
    Ask --> Re["Recheck: uncommitted work, agents working there"]
    Re --> Land["Merge lands"]
```

| Readiness check                                              | Next step on failure                                 |
| ------------------------------------------------------------ | ---------------------------------------------------- |
| No uncommitted or untracked work in the worktree             | Commit it                                            |
| No team agent still working there                            | Wait until it is idle                                |
| No ongoing backlog item on the worktree's own board          | Finish the item                                      |
| No file the branch changes is reserved by another agent      | Wait for the reservation                             |
| `git merge-tree` predicts no conflict with the main checkout | Merge the main branch into the worktree branch first |

`/worktree merge` runs the same check; typing `/worktree merge <branch>` is consent and asks nothing, while a request in chat still gets one confirmation. Merging an isolated child's saved result (`coordinate merge` with `id`, `/agents merge`) waits until the child stops working. The dialog offers **Allow all worktree merges for this session**.

### Landing through the shell

`git merge`, `pull`, `rebase`, `cherry-pick`, `revert` and `am` through `bash` ask the same way, in every mode, when they act on the main checkout while it is on the default branch (`origin/HEAD`, else `main` or `master`). The dialog names the command and branch; its session answer is the same grant as the tool's (`/permissions grants`, `/permissions grants clear`). With no one to ask the call is refused and nothing changes. A Claude `Bash` allow rule does not answer it; a `PermissionRequest` hook can.

| Case                                                                                                                     | Asks?                                   |
| ------------------------------------------------------------------------------------------------------------------------ | --------------------------------------- |
| Feature branch in the main checkout; linked worktree updating its own branch                                             | No                                      |
| Linked worktree naming the main checkout (`git -C <main>`, `cd <main> &&`, `--work-tree`)                                | Yes                                     |
| Moving the default branch: `branch -f`, `update-ref`, `checkout -B`, `switch -C`, `push . src:main`, `reset` to a commit | Yes (same forms on other refs: no)      |
| `--abort`, `--continue`, `--quit`, `--skip`, `pull --dry-run`, `commit`, `push` to a remote                              | No                                      |
| `merge --no-commit`, `merge --squash`, `cherry-pick -n`                                                                  | Yes                                     |
| `!git merge x` you type                                                                                                  | No (consent); a hook deny still refuses |

The command is read through wrappers (`env`, `timeout`, `sudo`), `git -c`, lists, `if`/`for` bodies, substitutions, `sh -c`, `eval`, heredoc and `echo … | sh` scripts, and `find -exec`. A destructive line that also lands stays `shell.destructive` (with its restore point) and offers no session answer. Hooks run first, so a `PreToolUse` deny refuses before any dialog. The guard fails open when the command, checkout or default branch cannot be determined, and does not see an interpreter running `git merge`, a git alias, `cd ..`/`cd "$X"` or a `powershell` command. Server-side branch protection is the strongest backstop.

## Catastrophic and publishing commands

`full` runs destructive commands without asking, because git or a restore point can usually bring the work back. It cannot bring back a wiped home folder or a published package, so two classes of shell command are judged on their own.

| Class                | Matches                                                                                                                                                                                                                                                                                                                                                                   | Asks in                       |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------- |
| `shell.catastrophic` | A recursive `rm`, or a `find` that deletes with nothing before the deletion to narrow it, on `/`, the home folder, `~/.ssh`, `~/.gnupg`, a system folder, the workspace root, or a folder that holds one of them; a recursive `chmod`, `chown` or `chgrp` on the same places except the workspace root; formatting, repartitioning or overwriting a disk                  | `manual`, `workspace`, `full` |
| `shell.publish`      | `npm`, `yarn npm`, `pnpm`, `bun`, `cargo`, `uv` and `poetry publish`, `npm`, `pnpm` and `bun unpublish`, `twine upload`, `gem push`, `docker push` and `docker build --push`; `gh` commands that change something, and `gh api` with a write method or fields; `git remote add` and `set-url`; `crontab`, `at`, `launchctl load`/`bootstrap`/`enable`, `systemctl enable` | `manual`, `workspace`         |

- **What narrows a `find`.** A test before the deletion, such as `-name '*.pyc'`, `-mtime +7` or `-exec grep -q old {} \;`. `! -name keep`, `-name '*'`, `-type f` and a test after `-delete` do not: nearly everything would still go.
- **Where it looks.** Inside `if`, `for`, subshells, `sh -c`, `su -c` and text piped or fed to a shell. After `cd X` the command is judged in X; when X is a variable, it is left to the check below.
- **What stays as it was.** A path below a protected folder (`rm -rf build`, `rm -rf ~/.cache/x`), a filtered `find . -name '*.pyc' -delete`, `chmod -R u+w .` and `git reset --hard` run in `full`. An isolated subagent may clear its own worktree.
- **Not publishing.** Dry runs, `--help`, and reads such as `gh pr view`, `git remote -v` and `crontab -l`. A `gh api graphql` call is a read when the command spells out its query and the query has no `mutation`.
- **Answers.** Neither class has a session answer, so each call asks. A Claude `Bash` allow rule answers `shell.publish`, not `shell.catastrophic`. A `PermissionRequest` hook you configured can answer both, because its answer is yours. With no one to ask, the call is refused.
- **Commands you type.** `!npm publish` is your consent and runs; `!rm -rf ~` still asks.
- **PowerShell.** `Remove-Item -Recurse`, `rd /s` and `format` on a drive, a profile, a system folder or the current folder count as catastrophic.

The command is read as text, so a path built at run time (`rm -rf "$DIR"`) or a script that deletes is not seen here. The check below covers `rm` in those cases. Both catch mistakes; neither is a security boundary.

### Recursive deletes as they run

In the shells Octocode starts, `rm` looks at a recursive delete once more, after the shell has filled in variables and wildcards. So `rm -rf "$DIR"/*` with an empty `DIR`, or an `rm -rf` inside a script, is stopped before it wipes your home folder.

- **What it refuses.** A delete that would take one of the protected folders in the table above, a folder that holds one, or everything visible in one (`~/*`). One such name refuses the whole command: nothing is deleted, and the message names the folder.
- **What runs as usual.** Every other `rm`, with its own questions, output and exit code. A link to a protected folder can be removed; `link/`, which means the folder behind it, cannot. An isolated subagent may clear its own worktree.
- **When it does not check.** In `bypass`, and for the one command whose `shell.catastrophic` question you, or a `PermissionRequest` hook, answered with yes. That covers everything the command starts, a server left in the background included, for as long as it runs. The next command is checked again.
- **Commands you type.** `!` commands are checked the same way.
- **If the check cannot run**, for example in a damaged installation, recursive deletes are refused with the cause. Other deletes still work. If Octocode cannot write its own `rm`, for example because its agent folder is read-only, the session warns at the start and recursive deletes are not checked.

It does not see `/bin/rm` or another program called by its full path, `find -delete`, a program that deletes files itself, a command run with a cleaned environment or another `PATH`, a login shell (`bash -l`) that puts the system folders first on the path, `cmd.exe`, or PowerShell. It also does not see `rm -rf */` when that leaves a file behind, or a loop that deletes a folder's entries one at a time.

## Credential files

A shell or research-tool call that names a file holding API keys or tokens asks in `manual` and `workspace`, because what it prints enters the model context. In `full` it runs and is recorded. The check reads the paths a call spells; a path built at run time (`cat $X`, a glob) is not seen.

A read of another coding agent's credential store asks in `full` too. This is a deliberate exception to "`full` asks nothing": those tokens are that program's own sign-in, and Octocode never needs to read them. In `full` the dialog offers **Allow reads of &lt;store&gt; for this session**, so each store asks once per session; `/permissions grants clear` forgets the answer. In `manual` and `workspace` every read asks, as for Octocode's own store. Only `bypass` reads them without asking.

| Covered                                                                                           | Notes                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auth.json` of the agent directory, the Octocode home and, when Pi's folders are a fallback, Pi's | Also the folders that hold one, and `mcp-auth.json`                                                                                                                                |
| `models.json`                                                                                     | Only when it holds a literal `apiKey`; a `$NAME` or `!command` reference holds no secret                                                                                           |
| Other tools' files under the home folder                                                          | `~/.aws/credentials`, `~/.config/gh/hosts.yml`, gcloud and Azure token files, `~/.docker/config.json`, `~/.kube/config`, `~/.netrc`, `~/.npmrc`, `~/.pypirc`, `~/.git-credentials` |
| Keychain read commands                                                                            | `security find-generic-password`, `secret-tool lookup`, a PowerShell run with `-EncodedCommand` (Windows Credential Manager) and similar                                           |
| Octocode's print commands                                                                         | `octocode auth print-api-key`, `octocode auth print-bearer-token`                                                                                                                  |

| Another coding agent's store (asks in every mode) | Covered                                                                                                |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Claude Code                                       | `~/.claude/.credentials.json` (or under `CLAUDE_CONFIG_DIR`) and its folder                            |
| Codex                                             | `$CODEX_HOME/auth.json` (default `~/.codex/auth.json`) and its folder                                  |
| OpenCode                                          | `~/.local/share/opencode/auth.json` (or under `XDG_DATA_HOME`), its folder, and `opencode auth export` |
| Copilot CLI                                       | the `~/.copilot` folder and `~/.copilot/config.json`                                                   |
| Gemini CLI                                        | the `~/.gemini` folder and `~/.gemini/oauth_creds.json`                                                |

At startup, a loose-permission or in-git-work-tree warning also covers each `auth.json` the session loads and a `models.json` with a literal key. Shell commands start without the provider keys of built-in providers, Amazon Bedrock's bearer token (`AWS_BEARER_TOKEN_BEDROCK`), `OPENAI_CUSTOM_HEADERS` and the variables a custom provider's `apiKey` names in `models.json`; `bash.inheritProviderKeys` keeps them.

### Shell sandbox read denials

While the shell sandbox is on (`sandbox.mode`), a sandboxed command cannot read these, in any permission mode and for read-only subagents too:

| Denied                                                          | Where it comes from                                                                            |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `auth.json`, `mcp-auth.json`, and a `models.json` holding a key | the agent directory (`OCTOCODE_CODING_AGENT_DIR`), the Octocode home and Pi's fallback folders |
| `web/`, `api/` and `child-credentials/`                         | the Octocode home: session and daemon tokens, subagent handoffs                                |
| `.ssh`, `.aws`, `.gnupg` and their contents                     | your home folder (`HOME`)                                                                      |

On macOS the read fails inside the command and the result names the refused path; on Linux a denied folder looks empty and a denied file is missing, with no error and no note ([sandbox reads](sandbox.md#reads)). A command that really needs one (for example `git push` over SSH) runs outside the sandbox only through the usual `shell.unsandboxed` approval: the agent retries it with `sandbox: false` and you are asked. With the sandbox off, or in `bypass` mode with `sandbox.mode` at `auto`, this list does not apply.

## Subagent permission asks

A subagent starts in its parent's mode with the kinds you allowed for the parent's session. When it still needs approval, the ask goes to its parent:

```mermaid
flowchart TD
  A[Subagent asks] --> B{Parent mode or a kind you allowed covers it?}
  B -- yes --> C[Allowed once, audited]
  B -- no --> D{Parent has a dialog?}
  D -- yes --> E[Your dialog, labelled with the subagent]
  D -- no --> F[Refused with the reason]
```

| Case                                                                                     | Result                                                                                       |
| ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| The parent's mode or a kind you allowed ("Allow all shell commands") covers every action | allowed without a dialog; external messages, worktree merges and cookies never pass this way |
| No dialog (print mode, `--no-dialogs`)                                                   | refused: nobody can confirm; the subagent reports what it needs                              |
| Its earlier ask still open                                                               | refused until that one is answered                                                           |
| More than 10 asks in a minute                                                            | the rest of that minute is refused                                                           |
| You leave an ask unanswered for 10 minutes                                               | refused; the parent agent is told what waits, so it can ask you                              |

An external agent (ACP) asks the same way: in `full` and `bypass` it proceeds once and is logged; with nobody to ask it is told you refused.

The parent agent never approves for you: a subagent's message is information, not consent. It answers questions you already settled and asks you otherwise.

## Subagents and shared git state

A subagent in the shared working tree (not `isolate: "worktree"`) is refused shell commands that change git state other agents share, in every mode, before hooks. The refusal tells it to leave git to its parent and report changed files. An isolated subagent works in its own worktree and keeps these commands.

The main session is asked, not refused, before `git stash`, `git restore` or `git checkout -- <path>` (or `.`) while another live session works in the same checkout, because they can discard that session's uncommitted work. It asks in `manual` and `workspace`; in `full` it runs and is recorded, and where nobody can be asked it is refused. Without a peer session these commands follow the usual mode rules.

| Refused                                                                                                                                                                                                                                           | Allowed                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `add`, `rm`, `stash` (except `list`, `show`, `create`), `commit`, `reset`, `restore`, `checkout -- <path>` or `.`, `switch`/`checkout` that moves HEAD or rewrites files, `merge`, `rebase`, `pull`, `cherry-pick`, `revert`, `am`, `mv`, `clean` | Dry runs (`-n`, `--dry-run`) of `add`, `rm`, `commit`, `mv`, `clean`, `pull`; a new branch at HEAD (`git switch -c x`) |

The check reads past wrappers, `VAR=value`, chains, `eval` and `bash -c`/heredoc/`echo | sh` scripts; quoting and variable tricks can get past it.

## Desktop control

The `desktop` MCP server (Cua Driver, [MCP reference](mcp-reference.md#built-in-mcp-host)) clicks, types and reads the screen of your real desktop, where every open app and signed-in session is within reach. In your own session every call to it asks `desktop.control`, in `manual`, `workspace` and `full`; only `bypass` allows it. No session grant covers it, so each call asks again, unless its server entry declares the tool read-only (`roles`): that call stays an `mcp.read`.

The bundled `desktop` profile declares `desktop.control`. Starting it asks in every mode but `bypass`, `full` included, and every spawn asks again: no session grant or remembered profile answers it. Approving is the consent for that child's whole run, because a subagent cannot ask anyone; its desktop calls then run without a prompt each. The bundled `desktop` profile is `readOnly` and has no shell: its child cannot change the repository with its own tools, while its desktop calls are decided by `desktop.control` alone. That guard does not limit the apps it drives, which can change files or run commands (a terminal or an editor, say), so your approval of a start is the control: give a task that names one app. A launch or a call targeting a terminal, code editor, password manager or Keychain app (Terminal, iTerm2, VS Code, Cursor, Xcode, JetBrains IDEs, 1Password and similar; matched by name, bundle id or the process a call targets) is refused in every mode, `bypass` included. A process Octocode cannot identify is not refused. A task can also list the only apps its child may control (`apps`, for example `["Calculator"]`): the start dialog names them, and a call that targets any other app is refused in every mode, naming the app and the list. The match ignores case and `.app`, a bundle id matches by its last segment, and a process that cannot be identified is not refused. The list narrows the child and never lifts the denylist above; only `OCTOCODE_DESKTOP_ALLOW_APPS` does.control`alone. On-screen text is untrusted, like a page. Some tools ask on every call even inside an approved child, because they ask `desktop.sensitive`, a class no start approval or session grant answers (the child's ask reaches you through its parent): `clipboard_read`, `clipboard_write`, `kill_app`, `replay_trajectory`, `escalate_session`, `start_recording`, `browser_download`and`browser_set_input_files`. The typed browser tools of the`desktop` server carry the browser checks as well: a call that is also one of those asks once, naming every class ([native features](browser-and-desktop.md#desktop-control)).

## MCP tools

```mermaid
flowchart TD
    C["MCP tool call"] --> R{"Server entry declares the tool<br/>read-only (roles reader, search, judge, readOnly)?"}
    R -->|yes| Read["mcp.read: never asks, recorded"]
    R -->|no| H{"Server marks destructiveHint: true?"}
    H -->|yes| Des["mcp.destructive: asks in manual and workspace,<br/>no session grant covers it"]
    H -->|no| W["mcp.write: manual asks; workspace and full allow;<br/>a session grant covers one tool name"]
```

The role alone decides a read: a call's arguments belong to the server and are not read, so an argument that turns a declared read into a write still counts as a read unless the server's own consent gate or `destructiveHint` says otherwise. Plan mode and read-only roles use the same rule. Annotations other than `destructiveHint: true` are discarded, so server hints cannot waive an approval or mark output trusted.

### Provenance

A tripwire for prompt injection: text from an untrusted source that reappears in a consequential call asks (in `manual` and `workspace`; `full` records it, and asks only when the call is destructive, writes outside the workspace (a shell redirect included), writes an instruction file, saves a memory, uploads or messages outside).

| Source                                                                                                         | Treated as                                                                                                                                                                           |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Every MCP result, network program output (`curl`, `wget`, `ssh`…), `gh` and `glab` output, a subagent's report | Untrusted                                                                                                                                                                            |
| Tools a trusted entry declares `reader` or `search`: text from workspace paths                                 | Trusted; a path outside the workspace makes it private (a later web request or network command repeating it is a hit); a cursor page takes its origin from the page that returned it |
| A shell read of a file outside the workspace (`cat ~/.ssh/config`)                                             | Private                                                                                                                                                                              |
| Team mail from another agent, and the text of each attachment it references                                    | Untrusted; a `fromAttachment` write of that attachment into a consequential path is a hit even unread; a message you typed is trusted                                                |
| A subagent whose harness reports it read nothing untrusted (signed with the child's secret)                    | Clean; its report is trusted                                                                                                                                                         |
| `git clone`/`fetch`, package managers, `docker pull`, `python -c`, `node -e` output                            | Not untrusted (a known limit of a text tripwire, not a safety claim)                                                                                                                 |

Consequential: every MCP call's arguments, an `agent` call (a `message` as a `task`), a subagent's task, and text written into an instruction file a later session loads ([below](#instruction-files)). Text the agent wrote itself is no hit. Echoes of supplied arguments, an existing workspace path, the working folder, a model id, or what the task itself said are no hit. Output a background `bash` job delivers is indexed like a foreground result (only the tail the report carries). A provenance ask from one subagent offers **Allow text from `<agent>` for this session**, revoked with other grants. It does not cover a write to an instruction file, which offers no session answer.

#### Instruction files

Later sessions follow what is in `AGENTS.override.md`, `AGENTS.md` and `CLAUDE.md` (any folder), and in `SYSTEM.md` and `APPEND_SYSTEM.md` (a config folder such as `.octocode/`). Outside text written into one asks in every mode but `bypass`. The ask covers:

- `file`, `edit` and shell writes, also through a link;
- `git apply`, `git am` and `patch`, when the command or its patch text names the file;
- an MCP call with an argument that names the file;
- a shell write whose target cannot be read from the command (`> "$F"`, `tee AGENTS.{md,txt}`), because it could be one;
- a command that both downloads something and writes the file (`curl -o AGENTS.md`, `curl … > CLAUDE.md`, `wget -O`), even when nothing was read before. Octocode does not follow what was downloaded through the line, so a download that only shares the line with the write asks too: run them as two commands.

Not covered: a write made by a script the command runs (Python, Node), and a file that received outside text under another name and is renamed later.

### Hook-initiated MCP calls

A hook that calls an MCP tool (`mcp_tool`, see [hooks](hooks.md)) passes the same permission step as a model call (classification, provenance, hook asks, read-only role refusals) after the cloud-metadata invariant. A refusal fails the hook with the reason. PreToolUse hooks and extension `tool_call` handlers do not run for the hook's own call (they would rerun the hook). A tool hidden by `toolExposure` or no longer offered is refused. In `manual` and `workspace` you may be asked while the hook's timeout runs. Not gated, to avoid waiting on themselves: a `PermissionRequest` hook, and a hook call made while another is being decided (refused).

## Read-only roles

A subagent whose profile sets `readOnly: true` (bundled `reviewer`, `researcher`, `browser`, `desktop`) is refused changes in every mode, `full` included, before any dialog.

| Tool                    | The role may                                                                                                                                                                                                                                                                                                                                                    |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `file`, `edit`, `write` | Change only its scratch folder, `.octocode/agent/temp/`, `.octocode/agent/<topic>/tmp/` and Markdown under `.octocode/`, except files a later session loads (`skills/`, `agents/`, `prompts/`, `hooks.json`, `settings.json`, `mcp.json`, `SYSTEM.md`, `AGENTS.md`, `CLAUDE.md`) and `.octocode/agent/` outside `temp/`                                         |
| `bash`                  | Run commands that write nothing outside those places; refused when a write is seen or cannot be placed (`sqlite3` open for writing, awk with its own output or `system()`), or when a variable may swap the program run (`PATH=/tmp/x cat f`, `export X=1`, `[[ -v 'a[$(cmd)]' ]]`, as in the reservation table below)                                          |
| `git`                   | Read only: `status`, `log`, `diff`, `show`, `blame`, `grep`, `ls-files`, `ls-tree`, `rev-parse`, `rev-list`, `describe`, `shortlog`, `cat-file`, `show-ref`, `format-patch --stdout`; `branch`, `tag`, `remote`, `stash`, `worktree`, `notes` only to list. No `-c`, `--git-dir`, `--work-tree`, program-setting variables, or words that may expand to options |
| `octocode`              | Nothing: any run is refused (plan mode too)                                                                                                                                                                                                                                                                                                                     |
| MCP tools               | Only tools their server declares read-only, plus the browser's                                                                                                                                                                                                                                                                                                  |

It is a policy, not a sandbox: a program that writes by itself (`node script.js`) is not seen here (it is refused only while another agent holds a reservation, see below). Roles themselves: [native features](tools.md#configuration).

## Reservations and the shell

Team reservations ([native features](tools.md#file-mutation-guarantees)) bind `file` and every `bash` write target Octocode can name. A command whose targets it cannot name is not checked, so inspect files after concurrent shell work.

| Named (checked)                                                                                                                                                     | Not named (unchecked)                                                         |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| Redirects, `tee`, `rm`, `mv`, `cp`, `sed -i`, a sed `w` file, `git format-patch -o`, `git archive -o`, a path spelled through a variable the line sets to a literal | `> $FILE` with `FILE` unset in the line, a script, `sed -f`, `git checkout .` |

The unchecked column holds only while nobody else holds a reservation; for the read-only role it always holds. Once a peer holds one, script file runs are refused (below).

While another agent holds any reservation, `bash` also refuses commands whose writes cannot be named. The refusal names the reservation and the fix.

A package script or build run (`yarn test`, `npx vitest`, `make`) asks instead, because it may write a reserved file. Reservations held by this session's own subagents never ask, since you delegated those paths. Answer **for this session** to stop asking about that holder; `full` mode runs it without asking.

```mermaid
flowchart LR
    L["bash line"] --> R{"Another agent<br/>holds a reservation?"}
    R -->|no| Run["Normal rules"]
    R -->|yes| Q{"Interpreter code, unreadable code,<br/>computed program, or unnamed write?"}
    Q -->|no| Run
    Q -->|"confined Node"| Run
    Q -->|yes| X["Refused: reservation named"]
```

| Refused while a reservation is held                                          | Examples                                                                                   | Fix                                                |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | -------------------------------------------------- |
| Script file run                                                              | `node x.js`, `python3 x.py`, `bash build.sh`, `./x`                                        | Confined Node (`node <flags> x.js`), or wait       |
| Inline interpreter code                                                      | `python -c`, `node -e`, `perl -e`, `ruby -e`                                               | Confined Node (below), or wait                     |
| Code the parse cannot read                                                   | `bash -c "$X"`, `eval $X`, `source <(…)`                                                   | Spell the command out                              |
| Computed program name, unreadable wrapper                                    | `$PY -c …`, `timeout $T make`                                                              | Spell the program                                  |
| `xargs`/`parallel` whose input could pick the written file                   | `ls \| xargs tee a.ts`                                                                     | Name program and files                             |
| A variable the shell or programs read, or one already exported, set anywhere | `PATH=/tmp/x; cat f`, `env PATH=/tmp/x rg f`, `export X=1`, `unset PATH`, `NODE_OPTIONS=…` | Use a name of your own (`D=/tmp/out`), or a number |
| A `-v` test of a subscript the line does not spell out                       | `[[ -v 'a[$(cmd)]' ]]`, `[ -v a[$i] ]`                                                     | Test a plain name (`-v a[0]`)                      |
| Reader with a writing option and a computed word                             | `sort $X in`, `rg "$PAT" src`                                                              | Start with a literal, or `--` first                |
| Git line that names a program                                                | `--upload-pack`, `rebase -x`, `GIT_SSH_COMMAND`                                            | Harmless values (`color.*`) run                    |
| PowerShell                                                                   | Unless read-only                                                                           | —                                                  |

The line is read as the shell reads it: groups, functions, `if`/`while`/`for`/`case` bodies, subshells, substitutions, `bash -c`/`sh -c`/`eval`/`trap` (four levels), `find -exec`, code piped or redirected into an interpreter, through wrappers (`sudo`, `ionice`, `flock`, `uv run`, `npx`…). Not detected: `su -c`, other runtimes (`bun -e`, `php -r`, `lua -e`), an interpreter started by another program (`ssh`, `make`, a saved script). Outside reservations, `workspace` mode asks for none of these.

### Confined Node

Node runs under a reservation in one exact form: `node --permission --no-experimental-sqlite [--allow-fs-read=<literal>]… -e '…'` (or `-p`, `--eval`, `--print`, or `-` with a quoted heredoc), with nothing expanded outside single quotes and no `PATH`, `NODE_OPTIONS`, `export` or other `--allow-*` set. Node's permission model then refuses writes and child processes: a seat belt against accidents, not a boundary against malicious code. The same flags before a script (`node --permission --no-experimental-sqlite --allow-fs-read=* x.js`) run it confined, with no `--allow-*` that lifts the limits. A `node` missing only the flags before inline code is rewritten with them (`--allow-fs-read=*`), rechecked, and run if it passes; the result says so and a write fails with `ERR_ACCESS_DENIED`. Any other fault is refused with the fault named.

## Claude permission rules

Octocode always applies a partial Claude permission-rule adapter, independent of hooks (`disableAllHooks` does not disable it; child sessions inherit it). It reads `permissions.deny`, `ask` and `allow`, never writes them, and does not import another host's trust decisions.

| Scope         | File                                                                    | Activation                                                  |
| ------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------- |
| User          | `$CLAUDE_CONFIG_DIR/settings.json`, otherwise `~/.claude/settings.json` | Always                                                      |
| Project       | `<repository root>/.claude/settings.json`                               | Deny and ask always apply; allow needs native project trust |
| Project local | `<repository root>/.claude/settings.local.json`                         | Same                                                        |

```json
{ "permissions": { "deny": ["Bash"], "ask": ["WebFetch"] } }
```

```mermaid
flowchart LR
    C["Call"] --> D{"deny rule?"}
    D -->|yes| R["Refused"]
    D -->|no| A{"ask rule?"}
    A -->|yes| Q["Asks, even in full;<br/>a PermissionRequest hook can answer"]
    A -->|no| W{"allow rule?"}
    W -->|yes| M["Resolves an ordinary ask only;<br/>never an invariant"]
    W -->|no| N["Mode decides"]
```

| Topic        | Behavior                                                                                                                                 |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Keys read    | `deny`, `ask`, `allow`, `defaultMode`, `additionalDirectories`; others give diagnostics                                                  |
| Trust        | Allow rules, `acceptEdits`, `additionalDirectories` load only from user settings or a trusted project; restrictions load from any source |
| Path rules   | `Read(…)`/`Edit(…)`: deny and ask ignore letter case, allow does not                                                                     |
| Hiding tools | A tool-wide deny hides the tool; partial restrictions apply per operation                                                                |
| Headless     | An unanswered ask is refused                                                                                                             |
| Not covered  | MCP research tools (match their MCP names), managed settings, Codex rules                                                                |

### Bash rules and shell file targets

Rules match each command in lists, pipelines, subshells and redirects; `Bash` and `Bash(*)` are equivalent. Syntax the parser does not model (`for`, `if`, heredocs, `export`, computed program names) is refused only under a restriction (scoped `Bash` deny/ask, or a `Read`/`Edit` deny); under allow-only rules the mode decides. Wrappers (`timeout`, `time`, `nice`, `nohup`, `stdbuf`, `command`, `xargs`) expose the inner command to deny and ask in tested forms; an exec wrapper or effectful `find` cannot be bypassed by a wildcard allow.

Redirects, `tee` and the operands of `cat`, `head`, `tail`, `wc` are checked before the process starts, with or without a Bash rule.

| Rule                           | On shell targets                                   |
| ------------------------------ | -------------------------------------------------- |
| Path-scoped `Read`/`Edit` deny | Blocks the target, symlinks included               |
| Bare or `(*)` `Read`/`Edit`    | Does not apply                                     |
| Path-scoped file allow         | Covers the target, not the command                 |
| Broad `Bash` allow             | Covers ordinary targets; matching denies still win |
| Scoped Bash allow              | Still needs target approval or a file allow        |

Every agent `bash` call is also checked against the writes Octocode finds (`cp`, `mv`, `rm`, `touch`, `dd of=`, `curl -o`, `tar`, `sed -i`, `git -C`, `find -delete`/`-exec`, `bash -c` scripts…). A write outside the repository, or to a file a later session runs or loads, asks as `file.outside` in `manual` and `workspace`: git hooks and config, `.git`, `.pi`, `.claude`, `.codex`, `.cursor` and `.agents` at the root, instruction files at any depth (`AGENTS.md`, `AGENTS.override.md`, `CLAUDE.md`), and what `.octocode/` loads (`SYSTEM.md`, `APPEND_SYSTEM.md`, `models.json`, settings, hooks, skills and the rest), compared under the same spellings as above. The `file` tool asks the same way. Unresolvable targets are refused under a scoped restriction; otherwise `manual` and `workspace` ask and `full` proceeds. The `file` tools refuse a file that is not valid UTF-8: replace it whole with `write`. This is a policy adapter, not a filesystem sandbox.

## Plan mode

`/plan` (or `/permissions plan`) adds a constraint over the current mode, `full` included: executable hooks pause, and shell execution, mutation tools and delegation are blocked; `/permissions plan off` leaves it. Plan state follows the session branch. Allowed operations, approval, transport support and the trusted-extension boundary: [native planning](tools.md#planning-mode).
