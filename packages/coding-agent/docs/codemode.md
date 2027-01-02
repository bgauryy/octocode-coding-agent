# Codemode

`codemode` runs one JavaScript script that calls several tools without a model turn between calls. Only what the script prints or returns reaches the model, so large intermediate results stay out of the conversation.

It is offered in the main session on macOS, and on Linux with `bwrap` installed.

## When to use it

| Situation                                  | Use                        |
| ------------------------------------------ | -------------------------- |
| One command or one tool call               | `bash` or the tool itself  |
| Builds, tests, git, installs, servers      | `bash` (jobs, own timeout) |
| Writing or editing files                   | `file`, `edit`             |
| Several independent lookups at once        | `codemode`                 |
| A loop, filter or join over many results   | `codemode`                 |
| Reading JSON and printing a few fields     | `codemode` (`fs.readJson`) |
| Calls where each needs the previous result | `codemode`                 |

A script that only wraps one command is slower than running the command.

## What a script can do

A script is an async function body: use `await` and `return`.

| Name                                             | Purpose                                                                                                                                             |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tools.<name>(args)`                             | Call a session tool by its full name (for example `tools.mcp__octocode__localSearch`). Every call meets the same permission checks as a direct one. |
| `ALL_TOOLS`                                      | The callable tool names.                                                                                                                            |
| `fs.read`, `fs.readJson`, `fs.list`, `fs.exists` | Read workspace files, subject to the session's read rules. All are async.                                                                           |
| `json(result)`                                   | Unwrap an MCP result (`{content:[{text}]}`) to parsed JSON, or its text when it is not JSON.                                                        |
| `paged(name, args, max)`                         | Call a tool and follow its `next` cursors, up to `max` pages (default 10). Returns the parsed pages.                                                |
| `describe(name)`, `search(words)`                | Show a tool's description and parameters, or find tools by words.                                                                                   |
| `blocks()`                                       | List saved blocks.                                                                                                                                  |
| `input`                                          | The `input` argument of the call.                                                                                                                   |
| `print(...)`                                     | Output shown in the result.                                                                                                                         |

A wrong tool name fails with the likely name and the callable list.

A script cannot call `codemode`, `agent`, `sendMessage`, `coordinate`, `askUser`, `render`, `notify` or `compact`. It has no network, no `process`, no `require` and no `fetch`.

## How it runs

```mermaid
flowchart LR
  M[Model] -->|script| H[Host: codemode tool]
  H -->|run line| E[Executor process]
  E --> Q[QuickJS in WebAssembly]
  Q -->|call line| E
  E -->|call| H
  H -->|same checks as a direct call| T[Session tools]
  T -->|result| H
  H -->|result line| E
  E --> Q
  Q -->|print, return| H
  H -->|clipped result| M
```

1. The host starts an executor process inside an operating-system sandbox the first time a script runs. The executor loads QuickJS compiled to WebAssembly and stays warm for later scripts.
2. The host sends the script as one JSON line. Before it runs, a prelude binds `tools`, `fs`, `json`, `paged`, `describe`, `search`, `blocks`, `print` and `console`, then deletes the raw bindings.
3. Each `tools.*` or `fs.*` call becomes a JSON line to the host. The host answers it and sends the result back. Calls run concurrently.
4. When the script ends, the executor sends its output, return value, call count and time. The host keeps the start and end of the text and saves the whole result to a file when it exceeds the budget.

Up to two executors run at once; more scripts wait their turn. An executor is retired after 60 s idle, after 50 scripts, or after any failure or protocol error. A script that outlives its deadline is given one second to finish, then its process group is killed. Nested calls still running when a script ends are cancelled.

## Security and sandbox

A script is model-written code, so it gets no capability of its own. Three layers hold:

| Layer                    | What it enforces                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| WebAssembly VM           | The script runs in QuickJS inside WebAssembly with no `process`, `require`, `fetch`, timers or network. The only host access is the frozen `tools`, `fs` and `print` wrappers. Heap is 64 MB, and the WebAssembly memory has a hard 96 MB ceiling that holds even if QuickJS's own count is wrong. An interrupt handler stops a script that loops.                                       |
| Operating-system sandbox | The executor process runs under Seatbelt (`sandbox-exec`) on macOS and bubblewrap on Linux: it writes nothing, has no network, not even to this machine, and cannot read the home folder, credential paths or the workspace, apart from its own install files. On macOS it can start no other program. If the sandbox cannot start, the call fails: the executor never runs without one. |
| Host checks              | The host answers every call, so nothing the script asks bypasses a rule.                                                                                                                                                                                                                                                                                                                 |

What the host checks:

- **Tool calls** go through the same validation, permission rules and hooks as a direct call. The tool is checked as the nested tool, not as `codemode`. In a mode that refuses a write, a nested write is refused.
- **File reads** (`fs.*`) must stay inside the workspace, before and after following symlinks. Credential paths stay closed. The session's read rules apply: a deny rule refuses, and a rule that would ask also refuses, pointing the script at a tool, which asks.
- **Tools a script cannot call:** `codemode`, `agent`, `sendMessage`, `coordinate`, `askUser`, `render`, `notify` and `compact`. A loop of up to 1,000 calls would otherwise start children or message peers with no model turn between them.
- **Outside text:** when a nested call returns text from outside the workspace (a web page, an MCP server), the result is fenced as untrusted, as the nested call's own result would be.
- **Protocol:** each side parses every line it receives. A line that does not parse, or is over 32 MB, ends the run and the process is killed, so a confused executor cannot make the host act on a malformed request.
- **Saved blocks** are written through the `file` tool, so the permission mode decides whether they save.

What this does not do: a script run in a mode that allows a tool can use that tool at full speed with no model turn between calls. Choose the permission mode with that in mind.

## Limits

| Limit                     | Value                                                                            |
| ------------------------- | -------------------------------------------------------------------------------- |
| Time                      | 30 s by default; `timeout_ms` up to 300 s, nested calls included                 |
| Calls per script          | 1,000                                                                            |
| Printed output            | 2,000,000 characters                                                             |
| Result shown to the model | 30,000 characters; the whole text is saved to a file whose path the result gives |
| Heap                      | 64 MB                                                                            |

Nested calls run concurrently, and calls still running when a script ends are cancelled.

## Paged results

Search tools return a page and a `next` cursor. Counting one page gives a wrong total. Use `paged()`, or follow the cursor yourself. When a nested result had a `next` cursor the script never followed, the result ends with a note that counts may be partial.

## Saved blocks

A block is a script kept for reuse, stored as `.octocode/agent/codemods/<name>.js`. The first line is a comment holding its description.

- **Save:** run a script with `save_as` (a camelCase name) and `description`. It saves only when the script succeeds. Pass `input` so the script can run once. The file is written through the `file` tool, so the permission mode decides; if the write is refused the result says the block was not saved.
- **Use:** pass `use: ["name"]`. Each block is defined as `await name(input)`, where `input` is the argument you give it.
- **List:** call `blocks()`.

Names cannot match a script global (`tools`, `fs`, `print`, `json`, `paged`, `describe`, `search`, `blocks`, `input`, `console`). A block is at most 64 KB. Because `use` adds the block source before the script, line numbers in an error shift by that amount.

A block runs in the same sandbox as any script. Delete a block by deleting its file.

For something other agents or sessions need as a typed interface, use a skill or a local MCP tool instead; see [Skills](skills.md).
