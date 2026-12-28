---
description: Audit and fix correctness bugs, bottlenecks, and UX friction across user flows
argument-hint: "[area or flow]"
---

Run a complete audit-and-fix wave across ${@:-all major features and user flows in this repository}.

### Phase 1 — Systematic Flow Audit

Inspect each user flow end-to-end (CLI/startup, slash commands, TUI modals/overlays/input, session lifecycle, model/provider/effort/context routing, tools & subagents) against three checks:

1. **Correct?** — broken edge cases, state desync, bad fallbacks, silent failures, misleading diagnostics, untrusted/disabled state leaks.
2. **Can we optimize?** — cold-start delays, redundant I/O or refreshes, hot-loop allocations, unnecessary host round-trips, prompt/cache bloat.
3. **Better & smarter flow?** — intuitive `Enter`/`Tab` behavior, clear active/default markers, smart fallback chains, zero dead-ends, IDE-terminal-safe keybindings.

### Phase 2 — Plan & Disjoint Ownership

- File checkable backlog items for confirmed findings with exact `path:line` anchors and pass/fail checks.
- Fix each issue in its true owner (Rust `crates/` for runtime decisions & TUI, TypeScript `packages/` for definitions & host services; delete superseded code).
- Keep files disjoint across any delegated fixers; preserve existing user changes and prompt-cache stability.

### Phase 3 — TDD Fix, Cleanup & Verification

1. Reproduce or add a failing regression test for each fix first.
2. Implement minimal, clean, modular fixes with zero lint suppressions or broad catches.
3. Format touched files, run focused Rust & Vitest suites, then run the full repository check (`yarn run check`).
4. Close with a concise summary of every finding fixed, verification results, and any remaining follow-ups.
