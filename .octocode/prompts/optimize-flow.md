---
description: Trace and optimize one specific user flow or command end-to-end
argument-hint: "<flow-or-command>"
---

Trace and improve the `${@:-startup and model selection}` flow end-to-end from trigger to final user-visible state:

1. **Map the full path** with exact `path:line` anchors:
   - Entry (`argv`, keypress, pointer hit, or `/command` parser)
   - Client state & local overlay (`crates/octocode-tui/src/store/`, `ui/modals/`)
   - Wire frame / RPC / host port (`packages/contracts/`, `modes/rust-tui/`)
   - Core logic, settings & persistence (`packages/coding-agent/src/core/`, `crates/octocode-core-*`)
   - Rendered feedback (banner, modal, footer, status, notice)

2. **Evaluate every hop**:
   - **Correct?** Are defaults, flags (`--set-default`, `--local`, `--model`), error states, and concurrent updates handled accurately?
   - **Optimize?** Can a round-trip open in 0ms locally, pre-warm asynchronously after first paint, coalesce updates, or avoid redundant disk/network work?
   - **Smarter flow?** Can we cut keystrokes, make `Enter`/`Tab` do the obvious thing, preserve user intent on fallback, and show unambiguous state?

3. **Execute & verify**: implement the root-cause improvements in their owning crates/packages, add unit/integration tests covering happy path + edge cases, and run focused checks.
