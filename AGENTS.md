# Working on octocode-agent

Octocode is a coding agent forked from [Pi](https://github.com/earendil-works/pi). `../octocode/packages/octocode-pi-extension` is a migration reference only, never a dependency. Follow the [contributor rules](DEVELOPMENT.md#contributor-rules).

## TypeScript or Rust

Rust (`crates/`) is the core and is required: `yarn build` builds it and `yarn test` runs its tests. TypeScript (`packages/`) owns definitions, and services that need npm packages or user code, reached through host ports.

| Kind of thing | Owner | Examples |
| --- | --- | --- |
| Definition (data) | TypeScript | Markdown prompts and their assembly, tool names, schemas and descriptions, the provider and model catalog with compat flags and prices, settings, permission rules as data |
| Decision (logic) | Rust | The runtime that runs every agent: the loop, scheduling, steering, cancel, budgets, stagger, cooldown, retry, cache marker plan, thinking mapping, cost, the permission pipeline, native tools, compaction trigger and cut point, session writing, the terminal UI |
| Service (needs npm, the user's machine, or user code) | TypeScript, behind a host port | Provider SDK sends, sign-in and credential renewal, MCP calls, user hooks, feature handlers and TS-implemented tools, dialogs |

- **A host port carries a service, never a decision.** A request states what to do; its reply reports what happened.
- **One owner and one implementation per concern.** A concern that moves to its owner deletes its old copy in the same change.
- **TS defines contracts, Rust mirrors them.** Types live in TS (`packages/contracts`, `coding-agent/src/core/rust-core/napi-bridge.ts`); `octocode-core-contracts` mirrors them with fixtures TypeScript writes and Rust reads. Change TS first, then the mirror.
- **Requests stay identical when a concern moves.** Request bodies and prompt-cache prefixes do not change; prove it in the cache matrix.
- **Fallbacks that still exist** and are being replaced: process children for the subagents the runtime does not serve (browser, desktop, team children that take messages) and the Node terminal UI. The main session's loop runs in the Rust runtime too (`packages/agent` keeps the state, queues and tool-call preparation it serves). A missing addon is an error for the main session and for subagents (`yarn build:rust`), not a fallback. Do not add new fallbacks.

| Crate | Role |
| --- | --- |
| `octocode-core-contracts` | Mirror of TS wire, session and RPC types |
| `octocode-core-napi` | In-process addon, `target/release/octocode-core.node` |
| `octocode-core-loop`, `-ai`, `-tools`, `-policy`, `-session` | Agent loop and pooled subagents, streaming, tools, permission guards, JSONL and SQLite |
| `octocode-tui` | Ratatui terminal UI, the default (`OCTOCODE_TUI=node` selects the Node UI) |

## Owners

Paths under `packages/`; ✗ = must not.

| Path | Owns; ✗ must not |
| --- | --- |
| `coding-agent/src/core/` | Sessions, resources, prompt assembly; `application/` serves terminal and web; session lines via `session-manager/codec.ts`; Rust bridge in `rust-core/` |
| `coding-agent/src/octocode/` | Native tools, permissions, subagents, team, memory, hooks, recovery; `index.ts` composes (add via `composedLater`, never reorder) |
| `coding-agent/src/octocode/native/` | `prompts/` (Markdown), `tools/`, `hooks/`, `agents/`, `skills/`; ✗ prose in `.ts` except tool descriptions, fields and replies |
| `coding-agent/src/theme/` | Theme tokens, terminal UI kit; ✗ import `modes/` or `octocode/` |
| `agent/` | Agent loop, tool execution, events; ✗ app config or UI policy |
| `ai/` | Providers, model data, auth, cache wire behavior |
| `db/src/` | Schema, connections, `queries/`; import only `api.ts` |
| `mcp/src/` | Only MCP owner; others import `api.ts`; ✗ open connections elsewhere |
| `acp/src/` | ACP server and client via `host.ts`; ✗ import coding-agent |
| `tui/`, `terminal/src/` | Terminal components, `!`-line parsing; ✗ depend on the app or read settings |
| `common/src/` | Host-free utilities; ✗ import coding-agent, mcp, acp |
| `contracts/`, `telemetry/`, `projections/` | Serializable contracts, pure interpretation; ✗ DB, provider, DOM, Node or host code |
| `webview/` | Browser state, rendering; ✗ execute, authenticate, authorize |
| `octocode-agentic-testkit/` | Harness-agnostic behavior tests; ✗ import other workspaces |

## Essentials

- Read the implementation and callers first; fix behavior in its owner; reuse types and helpers. Keep safety checks, cancellation, cleanup, public contracts and user changes.
- One owner per unit, no cycles. Fail loudly: catch only expected cases; settle every promise you start.
- Keep the provider cache prefix stable: prompts, tools and history change only by appending. Prove it in the cache matrix (`ai/test/cache-matrix`, `coding-agent/test/octocode/cache-matrix`); see [prompt caching](packages/coding-agent/docs/prompt-caching.md).
- Yarn owns the only lockfile. Format changed files (`yarn oxfmt <files>` from the root), run focused tests (`test/octocode/**` needs `--config vitest.octocode.config.ts`), then `yarn run check`; full e2e after a wave. Never weaken tests or run paid evals unasked.
- Edit generators, never generated output. After prompt, tool-description or MCP-preset changes, inspect `.octocode/agent/tmp/agent-prompts/`.
- One full suite, `check` or Rust build per machine; run them in the background with output in `.octocode/agent/tmp/`.
- Fix tool errors in their owner, or file a backlog item with trigger and evidence.

## Docs

Docs are for users: current behavior, how to use it, why. No backlog ids, agent names, test counts, scores, measurements or change history; planned work is just "planned".

References: [development](DEVELOPMENT.md), [glossary](packages/coding-agent/docs/GLOSSARY.md), [docs index](packages/coding-agent/docs/index.md), [designs](docs/FEATURES.md), [scripts](scripts/README.md).
