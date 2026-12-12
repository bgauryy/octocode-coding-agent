# Following a turn from input to resume

When investigating a missing reply, first identify the workspace, session, branch and agent run. A team member can reuse a display name. A task can have several attempts, and several tasks can share a session.

## Where a turn goes

```mermaid
flowchart TD
  A["Terminal, web or editor"] --> B["Host session"]
  B --> C["Rust runtime"]
  C --> D["Provider adapter"]
  D --> E{"Tool call?"}
  E -->|Yes| F["Role and permission checks"]
  F -->|Allowed| G["Native tool or host service"]
  F -->|Denied| H["Tool result"]
  G --> H
  H --> C
  E -->|No| I["Final response"]
  C --> J["Session events"]
  J --> K["Transcript and mirror"]
  J --> L["View updates"]
  I --> J
```

| Question                                  | Where to look                                                                                           | What to expect                                                                                                                                                                                                                                                                                                 |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Who accepted my input?                    | [Interfaces](INTERFACE_ARCHITECTURE.md) and `packages/coding-agent/src/modes/rust-tui/`                 | The terminal greets the host, then the startup picker and conversation read the same channel in sequence. Pending input belongs to the active reader. Print and RPC sessions can run without a terminal.                                                                                                       |
| What instructions applied?                | [Context](CONTEXT.md) and `core/system-prompt-spec.ts` in the coding agent                              | Tool declarations and stable rules come first. Project and role instructions follow. Directory, environment, planning and MCP status come later so changes preserve the reusable prefix. A custom `SYSTEM.md` replaces the default preamble and drops the documentation section. Tool permissions still apply. |
| Why did thinking or output length change? | [Prompt caching](../packages/coding-agent/docs/prompt-caching.md), `packages/ai` and `octocode-core-ai` | The model catalog describes capabilities. Rust maps the requested thinking level, output budget and cache plan to the selected model. The adapter sends the request. Check the active model after a switch or fallback.                                                                                        |
| What is still running?                    | `octocode-core-loop`, `octocode-core-napi` and `packages/agent`                                         | Rust schedules turns, tool calls and pooled children. Host services report results. Cancellation can race a final reply. A final event can precede completion of awaited listeners. Wait for idle before assuming settlement.                                                                                  |
| Why did the display skip steps?           | [Terminal design](terminal-design-system/README.md) and `core/agent-session/delta-lane.ts`              | When listeners need individual updates, callback batches preserve their order. Otherwise the runtime can sample display updates. A rendered frame is a view of current state. Use the completed message for the final text.                                                                                    |

## Tools and side effects

The available set depends on role, model, configuration and connected services. Use the declarations for the active turn when diagnosing a missing tool. See [tool exposure](../packages/coding-agent/docs/tools.md) and [execution rules](EXECUTION_AND_PERMISSIONS.md).

| Native tools                                              | What to verify                                                                                                                                                                                                                            |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `file`, `edit`, `bash`, `codemode`                        | Check read coverage, the file revision, reservations and the commit receipt. Review the diff and verification result separately. A script can delegate several calls. Check each result before replaying a partially completed operation. |
| `agent`, `coordinate`, `sendMessage`, `notify`, `askUser` | Match the parent, child run, recipient, message and reply ID. Delivery, an answer and completion are separate events. Check [communication](AGENT_COMMUNICATION.md) before resending.                                                     |
| `backlog`, `backlogPlan`                                  | Check the attempt, callback phase, receipt and recorded completion. A retry can create another attempt.                                                                                                                                   |
| `memory`, `archive`, `compact`, `skill`                   | Check the selected scope and which material actually entered context. Compaction can replace older input with a summary for the next request.                                                                                             |
| `models`, `configuration`, `render`, `web`                | Confirm the active selection, configuration scope, returned content and any external service error. Rendering a result does not grant permission to execute it.                                                                           |

## Resume and local audit

1. Use `/resume` to select a conversation or `--session <id>` to target it. Confirm the directory and branch. Check the restored model and thinking level. An explicit thinking override is recorded for the next reopen.
2. For a missing turn, inspect the saved JSONL transcript first. The session writer records entries there. The host builds context along the selected branch with its applicable compaction summary. After an interrupted tool batch, provider history can contain a synthetic result to pair an unanswered call. Verify the actual file or service state before retrying.
3. If a saved turn is missing from a listing, distinguish the session file from its derived index. `transcripts.db` mirrors headers, entries and compaction summaries. A pending mirror can lag a successful save. Preserve the transcript.
4. For shared work, correlate `agents`, `agent_runs` and `agent_events` in `workspaces.db` with `messages`, `deliveries`, `leases` and `edits`. Check the relevant backlog audit and command receipt. Use `/permissions log` for permission decisions. Check retention and archives before concluding an event never occurred.

These records cover different parts of a run. They cannot prove every external effect of a shell command or reconstruct a provider's private reasoning. Keep transcript contents, tool arguments and local paths private when sharing diagnostics. See [entity ownership](ENTITIES.md), [storage and retention](../packages/coding-agent/docs/configuration.md#runtime-storage) and [database access](../packages/db/README.md).
