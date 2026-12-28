---
description: Deep correctness, performance, and UX review of a feature or module
argument-hint: "<feature-or-path>"
---

Perform a deep-dive audit and improvement pass on `${@:-the current feature changes}`:

1. **Correctness & Invariants**
   - Verify contract parity between TypeScript and Rust mirrors (`packages/contracts` <-> `octocode-core-contracts` / `octocode-tui/src/protocol`).
   - Check failure modes: missing credentials, disabled providers, untrusted folders, cancellation/Esc mid-flight, narrow terminals, and empty states.
   - Ensure every acquired handle, timer, listener, or child process settles on all exit paths.

2. **Performance & Footprint**
   - Eliminate duplicate reads, O(N^2) scans, uncached hot-path formatting, and unnecessary re-renders.
   - Verify provider prompt-cache prefix stability (append-only prompts, tools, and history).

3. **Smarter User Experience**
   - Check default selections, keyboard + mouse parity, clear active/default badges, and concise actionable error messages.
   - Fix confirmed defects and UX rough edges directly in their owner, prove them with tests, and report what was verified.
