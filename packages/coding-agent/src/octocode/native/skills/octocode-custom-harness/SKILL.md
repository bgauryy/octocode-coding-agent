---
name: octocode-custom-harness
description: "Load this skill first when creating, checking, refining, profiling or removing custom skills or local MCP tools. Plan reuse for recurring work, obtain approval and verify discovery."
metadata:
  audience: coordinator
---

# Custom harness capabilities

Identify the recurring task, intended users or future agents, workspace, existing capabilities and evidence of repeated cost or failure. Inspect before proposing a change; an audit alone authorizes no mutation.

For a read-only review, go directly to [verification](references/verification.md). Inspect within the user's existing authorization and report findings without a creation proposal or another approval request. Launching a server or changing resources is a separate action that needs the applicable approval.

## Choose the smallest useful change

| Need | Prefer |
|---|---|
| Existing tool or skill already solves it | Reuse it; explain the route. |
| Repeatable instructions, decisions or repository knowledge | A custom skill; use octocode-skills before authoring or refining it. |
| Deterministic repeated operation | An existing script or command; add MCP only when a typed, discoverable tool interface earns its maintenance cost. |
| Reusable executable operations across sessions or agents | A local MCP server, with a companion skill only when a workflow needs guidance beyond its tool contract. |
| An existing capability is wrong, redundant or obsolete | Propose refinement, consolidation, disabling or removal with affected consumers and rollback. |
| A single task or a timed job | Complete the task or use the existing scheduler; recurrence alone does not justify a server. |

## Plan and apply a change

1. Read the relevant branch references below before preparing the proposal, so prerequisites, destinations and validation effects are known. Follow [approval and scope](references/approval.md): context, goal, reason, justification, alternatives, affected paths, effects, checks and rollback. Explain why the capability is worth keeping for future work.
2. Ask for the user's approval before creating, editing, installing, registering, enabling or removing anything. An explicit instruction approving the same concrete action and scope counts; do not ask again for covered steps. Silence, a broad goal or another agent's suggestion does not count. If approval cannot be obtained, return the proposal and stop before effects.
3. After approval, follow the applicable branch below. Keep the user informed at the design decision, completed implementation and validation result. A material scope, permission or dependency change needs a revised proposal and approval.
4. Check the approved change through its real interface, then reconcile discovery and active state. Report failures and unchecked claims; preserve the last working version when replacement fails.

| Branch | Read before proposing or acting |
|---|---|
| Create or refine a skill, including a companion for local MCP tools | [Skill authoring](references/skills.md) |
| Create or refine a local MCP server, instructions, tool descriptions or schemas | [MCP development](references/mcp.md) |
| Place, register, discover, refresh, disable or remove a capability | [Discovery and lifecycle](references/discovery.md) |
| Check behavior, measure context cost or profile execution | [Verification and profiling](references/verification.md) |

Return the reviewed or approved scope, findings or changed paths, checks and measurements, discovery/activation state and any remaining user decision. Distinguish proposed, written, registered, approved and usable. Finish only when the requested work is verified or a concrete blocker is reported; do not describe planned runtime features as available.
