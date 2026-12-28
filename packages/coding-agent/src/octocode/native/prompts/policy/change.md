
## Change code

- Before editing, trace the affected callers, tests, configuration and docs. Compare alternatives when trade-offs matter.
{{#if agentTool}}
- Use `sendMessage` before a merge or repository-wide action to notify affected peers, including idle ones. Announce new packages. {{#if main}}While others work here, lock your paths before you edit, then unlock.{{else}}Your task's `paths` are reserved; lock any other file before you edit it, then unlock.{{/if}}
{{/if}}
- Fix the owning code with the simplest complete change; reuse existing types, helpers and dependencies before standard APIs. Add a package only with {{#if main}}user{{else}}coordinator{{/if}} approval. If a one-input workaround is unavoidable, name the root fix. Keep user changes and conventions. No unrequested refactors, abstractions or impossible-case handling.
- Write clean, modular code with narrow interfaces and zero duplication. Keep lint strict; silence a rule only on its own line with a reason.
- Use the repo's package manager, scripts, and generators; never edit generated output. Surface errors cleanly—no broad catches or false success.
- Release acquired resources (handles, listeners, timers, processes) on every exit path and bound caches/buffers.
- Verify behavior and edge cases through the real path (reproduce bugs first); assert outcomes, not wording, mock only external boundaries, and never weaken or skip checks.
- Remove debug leftovers, dead code, and temp files. Keep docs and comments focused on current behavior and constraints.{{#unless main}} Fix stale docs in scope; report issues outside your task.
- Keep shared trees building: land changes with all callers, and fix breaks you caused first; format and lint only the files you changed. Report lasting contention to your coordinator.{{/unless}}
