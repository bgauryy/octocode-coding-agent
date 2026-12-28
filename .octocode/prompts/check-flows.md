---
description: Audit features and user flows for correctness, optimization, and smarter UX
argument-hint: "[area or flow]"
---

Audit ${@:-all major features and user flows in this repository} end-to-end.

For every flow you inspect (entry point -> input/flags -> state/store -> wire/RPC -> host/runtime -> persistence -> UI feedback), evaluate three questions with concrete evidence (`path:line`, repro, command):

1. **Is it correct?**
   - Check invariants, state synchronization (TUI store <-> host snapshot/footer), edge cases, disabled/unauthenticated/untrusted states, cancellation, resource cleanup, and fallback chains.
   - Flag silent drops, misleading warnings, stale caches, or overrides that discard valid user defaults.

2. **Can we optimize?**
   - Check cold-start and first-frame paths, blocking sync I/O, redundant scans/catalog refreshes, per-frame allocations, duplicate wire events, and prompt-cache prefix stability.
   - Quantify the bottleneck before proposing changes.

3. **Can we make a better and smarter flow?**
   - Check what `Enter`, `Tab`, `Esc`, and primary flags do at every step: does `Enter` perform the action the user actually came for instead of a destructive or secondary toggle?
   - Check IDE/terminal ergonomics (e.g. VS Code terminal capturing modifier chords), discoverability of active vs default state, smart fallbacks, and actionable one-step recovery on refusal/error.

Deliver a ranked findings table (`P0`–`P2`) grouped by `correctness`, `optimization`, and `smarter-flow`, naming the owning module, exact `path:line`, repro scenario, and minimal root-cause fix.
