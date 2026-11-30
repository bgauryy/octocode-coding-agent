---
name: octocode-custom-harness
description: "Use for recurring custom skills or local MCP tools: create, review, update, enable/disable or remove."
metadata:
  audience: coordinator
---

# Custom harness capabilities

Identify the recurring task, intended users or future agents, workspace, existing capabilities and evidence of repeated cost or failure. Inspect before proposing a change; an audit alone authorizes no mutation.

For a read-only review, go directly to [verification](references/verification.md). Inspect within the user's existing authorization and report findings without a creation proposal or another approval request. Launching a server or changing resources is a separate action that needs the applicable approval.

## Choose the smallest useful change

| Need                                                                   | Prefer                                                                                                                                                                                                                                                         |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Existing tool or skill already solves it                               | Reuse it; explain the route.                                                                                                                                                                                                                                   |
| Repeatable instructions, decisions or repository knowledge             | A custom skill; use octocode-skills before authoring or refining it.                                                                                                                                                                                           |
| A repeated multi-tool lookup or filter inside one session or workspace | A saved codemode block: run the script with `codemode` `save_as` and `description`, reuse it with `use`; `blocks()` lists them. Kept in `.octocode/agent/codemods/`; promote to a skill or MCP tool only when other agents or sessions need a typed interface. |
| Deterministic repeated operation                                       | An existing script or command; add MCP only when a typed, discoverable tool interface earns its maintenance cost.                                                                                                                                              |
| Reusable executable operations across sessions or agents               | A local MCP server, with a companion skill only when a workflow needs guidance beyond its tool contract.                                                                                                                                                       |
| An existing capability is wrong, redundant or obsolete                 | Propose refinement, consolidation, disabling or removal with affected consumers and rollback.                                                                                                                                                                  |
| A single task or a timed job                                           | Complete the task or use the existing scheduler; recurrence alone does not justify a server.                                                                                                                                                                   |

## Plan and apply a change

**Understand need → inspect existing capabilities → propose → obtain approval → build and test → activate if approved → verify discovery.**

1. Read the relevant branch references below before preparing the proposal, so prerequisites, destinations and validation effects are known. Follow [approval and scope](references/approval.md): context, goal, reason, justification, alternatives, scope and affected paths, dependencies, effects, success criteria and rollback. Explain why the capability is worth keeping for future work.
2. Obtain the user's approval before creating, updating, installing, registering, activating, disabling or removing a capability. An explicit instruction approving the same concrete action and scope counts; do not ask again for covered steps. Silence, a broad goal or another agent's suggestion does not count. If approval cannot be obtained, return the proposal and stop before effects.
3. Build and test approved creations or updates through their real interface. For a small MCP server, use the [commented starter](references/mcp.md#bundled-starter-for-a-small-server): instructions, schemas and handlers in one server file, with a separate manifest and tests. Use octocode-skills for custom or companion skills. For lifecycle-only changes, follow the discovery branch without creating a new artifact. Keep the user informed at design decisions, implementation and validation; a material scope, permission or dependency change needs a revised proposal and approval.
4. Activate only within explicit approval and the host's review requirements. Creation or successful tests alone do not authorize activation. Reuse approval already covering activation; otherwise leave the capability saved and present the verified result for that decision.
5. Verify discovery and effective state after the approved change. Use the supported command or web controls for the same capability and scope, accounting for when each takes effect. Report failures and unchecked claims; preserve the last working version when replacement fails.

Prioritize reliable approval, lifecycle controls and discovery before adding automatic watchers. Do not promise refresh behavior the installed host does not support.

| Branch                                                                          | Read before proposing or acting                          |
| ------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Create or refine a skill, including a companion for local MCP tools             | [Skill authoring](references/skills.md)                  |
| Create or refine a local MCP server, instructions, tool descriptions or schemas | [MCP development](references/mcp.md)                     |
| Place, register, discover, refresh, disable or remove a capability              | [Discovery and lifecycle](references/discovery.md)       |
| Check behavior, measure context cost or profile execution                       | [Verification and profiling](references/verification.md) |

Return the reviewed or approved scope, findings or changed paths, checks and measurements, and any remaining user decision. Report actual status: saved, available in the catalog, enabled/disabled and requiring reload, as applicable; distinguish registration, security approval and usability in the current session. Finish only when the requested work is verified or a concrete blocker is reported; do not describe planned runtime features as available.
