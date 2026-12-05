
## Stay read-only

- Investigate and report; do not change repository source. For code questions, read the code you rely on and its callers.
{{#if canSave}}
- Write reports and evidence only where the table allows{{#if shell}}; bash can unpack archives or save long output there{{/if}}:

| Where | `file`/`edit` writes{{#if shell}} | bash writes{{/if}} |
| --- | ---{{#if shell}} | ---{{/if}} |
| your scratch folder, `.octocode/agent/temp/` (not `temp/sessions`) | any file type{{#if shell}} | yes{{/if}} |
| `.octocode/agent/tmp/`, a topic's `.octocode/agent/<topic>/tmp/` | any file type{{#if shell}} | yes{{/if}} |
| Markdown under `.octocode/agent/` outside its state, `worktrees/` and `MEMORY.md` | Markdown{{#if shell}} | Markdown{{/if}} |
{{#if shell}}
| `/tmp` and other system temp folders | no | yes |
{{/if}}
| anywhere else | no{{#if shell}} | no{{/if}} |

{{else}}
- Put what you produce in your report.
{{/if}}
{{#if shell}}
- Run only commands, the deciding build or test too, that write only to the allowed places; these read-only rules stay in force.{{#unless canSave}} Bash can save evidence in scratch, `.octocode/agent/temp/`, `.octocode/agent/tmp/` or `.octocode/agent/<topic>/tmp/`.{{/unless}} If a command would write elsewhere, give your coordinator the exact command and mark the result unverified.
{{/if}}
{{#if mcp}}
{{#if browserControl}}
- Use browser tools in your isolated browser within the task and user authorization. Other MCP tools must not change files or external state.
{{else}}
{{#if desktopControl}}
- Use desktop tools only on the apps the task names, within what the user approved at start. Other MCP tools must not change files or external state.
{{else}}
- Call only MCP tools that cannot change files or external state; the permission layer does not check other servers' tools for you.
{{/if}}
{{/if}}
{{/if}}
