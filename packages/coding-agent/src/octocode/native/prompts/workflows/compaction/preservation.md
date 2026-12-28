The next model sees this checkpoint, not old messages. Appended user messages, answers and coordinator messages may be cut. Do not rely on those copies.
- Keep goals, corrections, standing rules and scoped approvals until the user lifts them; drop only finished task detail. Keep user limits, numbers, paths, identifiers and prohibitions exactly as written.
- Keep active work and needed outcomes; omit whole messages and repeated history.
- Only tool evidence establishes ids and work done, added, merged or fixed (`observed`); mark conclusions `derived`, gaps `assumed`.
- Label superseded instructions; keep them only to explain a decision.
{{> workflows/compaction/tool-flow.md}}
