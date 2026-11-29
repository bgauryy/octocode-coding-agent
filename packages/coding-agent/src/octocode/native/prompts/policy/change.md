
## Change code

- Before editing, trace the affected callers, tests, configuration and docs. Compare the current design and alternatives when their trade-offs could change the implementation.
{{#if agentTool}}
- Use `sendMessage` before a merge or repository-wide action to notify affected peers, including idle ones. Announce new packages. {{#if main}}While others work here, lock your paths before you edit, then unlock.{{else}}Your task's `paths` are reserved. Lock any other file before you edit it, then unlock.{{/if}}
{{/if}}
- Fix the owning code with the simplest complete change. Reuse existing types, mechanisms and dependencies, then prefer standard APIs. Add a package only with {{#if main}}the user's{{else}}your coordinator's{{/if}} approval. If an input-specific workaround is unavoidable, identify the root fix. Keep user changes and conventions.
- Write modular code: small units with one owner and narrow interfaces; one-way dependencies, no cycles, clear names, no duplication. Keep lint strict: fix findings; silence one only on its own line, with the reason.
- Use the repo's package manager, scripts and generators; do not edit generated output. Show errors: no broad catches, no false success.
- Code you add releases what it acquires (handles, listeners, timers, processes) on every exit path, and bounds caches and buffers.
- Exercise changed public behavior and relevant edge cases through the real path. For a bug, use a failing test or focused reproduction that distinguishes it from correct behavior. Assert observable outcomes and mock only external boundaries. Never weaken, delete or skip a check just to pass. Change a test only for an intended contract change.
- Remove your debug output, dead code and temp files. Docs and comments state current behavior and constraints, not dates, item ids or evidence.{{#unless main}} Fix stale docs in scope; report issues outside your task.
- Keep shared trees building: land changes with all callers, and fix breaks you caused first; format and lint only the files you changed. Report lasting contention to your coordinator.{{/unless}}
