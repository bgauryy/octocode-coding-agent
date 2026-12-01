# Working on octocode-agent

Octocode is a coding agent forked from [Pi](https://github.com/earendil-works/pi). `../octocode/packages/octocode-pi-extension` is a migration reference only, never a dependency. Follow the [contributor rules](DEVELOPMENT.md#contributor-rules).

## TypeScript or Rust

TypeScript is the product and the source of truth. Rust (`crates/`) is an optional accelerator: everything must work with no Rust binary built.

| TypeScript (`packages/`) | Rust (`crates/`) |
| --- | --- |
| Behavior and policy: prompts, tool contracts, permissions, hooks, providers, model data, compaction, caching, settings, memory, backlog, DB schema | Hot, pure CPU/IO work behind an existing TS contract: file walks and search, JSONL parsing, process trees, pooled lean/read-only subagents, the opt-in Ratatui TUI |
| Anything a user configures or a test pins as a contract | Never reads settings; takes its inputs from TS |

- **TS owns the contract.** Types live in TS (`packages/contracts`, `coding-agent/src/core/rust-core/napi-bridge.ts`); `octocode-core-contracts` mirrors them. Change TS first, then the mirror.
- **Always a TS fallback.** Load the addon through `loadRustCoreNapi()` (`undefined` when absent) or an opt-in switch (`OCTOCODE_TUI=rust`, `subagents.engine`). Never make Rust required.
- **No second policy.** Rust guards (`octocode-core-policy`) and loops (`octocode-core-loop`) follow TS behavior; a behavior change lands in TS first, is mirrored, and gets a parity test.
- **Move code to Rust only for a measured gain** on a real path, and keep the TS path tested.

| Crate | Role |
| --- | --- |
| `octocode-core-contracts` | Mirror of TS wire, session and RPC types |
| `octocode-core-napi` | In-process addon, `target/release/octocode-core.node` |
| `octocode-core-cli` | `octocode-core` binary: `pool` and `rpc` |
| `octocode-core-loop`, `-ai`, `-tools`, `-policy`, `-session` | Pooled subagent loop, streaming, tools, guards, JSONL and SQLite |
| `octocode-tui` | Opt-in terminal UI; the TS interactive mode is the default |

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
