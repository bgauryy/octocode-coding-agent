Read when creating or refining a custom skill, including a workflow around local MCP tools.

# Skill authoring

Load octocode-skills before authoring or refining SKILL.md. It owns skill search, triggers, layout and validation. Resolve it from the available catalog or known installed skill locations, including the CLI package's skills directory. Check the effective inventory: an unadvertised copy may be loaded only when the host permits it and it was not intentionally disabled or excluded. If unavailable, report the dependency and request authorization to make it available; do not bypass its disabled state, substitute another workflow or install it without approval.

Before approval, identify real requests, an adjacent request the skill should leave to another owner, existing coverage and the smallest checkable result. Propose the skill's name, description, scope and necessary resources. After approval:

1. Create or edit only the approved folder. Keep the entry concise, put branch detail in directly linked references and deterministic operations in scripts. Bundle required resources; avoid absolute author-machine paths and implicit sibling imports.
2. Write a description that identifies the recurring user need and expected result. Keep context, purpose and operating constraints clear enough for a future agent to act without this conversation.
3. For a companion skill, document the configured MCP identity, prerequisites, intended tool sequence, outputs, permission boundaries and failure recovery. Read the current tool descriptions and schemas; do not duplicate an entire catalog or claim an unregistered tool is callable.
4. If a required server is missing, disabled, unreviewed or unassigned, explain that state and obtain any missing approval. Loading a skill does not authorize its scripts, servers or side effects.
5. Run octocode-skills' checker and relevant behavior checks. Exercise a normal request and a missing-input or failure branch. Verify the skill from its standalone folder and resolve every required reference.
6. Refresh discovery through the supported lifecycle, check the winning canonical path and test the loaded version. New or edited custom skills still need the host's security review before use.

Do not claim improved activation, latency or token cost from a shorter description alone. Report structural checks separately from actual host trials; run paid model evaluations only when authorized.
