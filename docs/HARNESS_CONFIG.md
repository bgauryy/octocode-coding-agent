# Harness configuration

How agents, skills, tools and MCP assignments are configured, who wins when sources disagree, and how the move to one authored document is staged. Shipped behavior is stated as such; everything else is **planned**: an optional execution QA agent and the later custom-harness slices below.

## Shipped

Source paths below are relative to `packages/coding-agent/src/`.

- **Skill eligibility.** `subagentMayUse` (`core/skills/eligibility.ts`) decides whether a skill may reach a child. It is applied to the `skill` tool listing, named selection in `captureSkillResourceSnapshot` (an actionable error) and role/task inlining (`withRoleSkills`, `taskSkillText`). Details: [skills](../packages/coding-agent/docs/skills.md#child-skill-inheritance).
- **Read-only resolver.** `octocode/harness-agents/resolve.ts` resolves an agent and `configuration/adapters/agents.ts` exposes it as `agent:<id>`.
- **Built-in document.** `octocode/native/harness.json` holds `toolSets`, `general` and `agents`, validated by `octocode/shared/harness-document.ts`; `octocode/subagents/profiles.ts`, `general-defaults.ts` and `core-tools.ts` read it.
- **Scoped document writes.** A workspace (`.octocode/harness.json`, trusted folders only) and a global (`harness.json` in the agent config folder, beside the settings) document override the built-in one: run > workspace > global > built-in; sections merge by key, an agent merges by field and arrays are replaced whole. A scope document may hold only `toolSets`, `general` and `agents` entries, so approval, trust and review state can never come from it (unknown keys are refused). They are written through the configuration catalog (`agent:<id>` with enable, disable, set or unset; `harness-config:<section>.<key>`), shared by the CLI and web. `preview` shows the scope, file, base revision, a semantic before/after, affected agents and content hashes, and writes nothing. `apply` takes the file lock, re-reads, refuses a file that changed since the preview (pass its `baseRevision`), validates the whole candidate and replaces the file by a rename, so it holds the old or the new document whole. A malformed file is left as it is and refuses writes until fixed. Saved changes reach sessions started later; a running session keeps what it loaded.
- **One source for launches.** The resolved document (run > workspace > global > built-in) is what a child launch reads: the tool sets (`toolSets`), the general defaults (`general.catalog`, `general.mcpDefer`), and per bundled agent its `tools`, `excludeTools`, `model` and `thinking`, `skills.list` and `skills.preload`, and `mcp.servers` or `mcp.tools` and `mcp.defer`. `subagents/profiles.ts` applies an agent's entry to its bundled role; a profile file of your own keeps its own fields, whatever an entry of its name says. A session reads the document when it loads its profiles, so a saved edit reaches sessions started later. A scope names the lists it changes inside `skills` and `mcp` and inherits the rest; naming `mcp.servers` drops an inherited `mcp.tools` and the reverse.
- **Bundled agents.** Each bundled role file holds only its name, description, prompt and the lifecycle and permission fields (`lean`, `headless`, `readOnly`, `linger`, `maxRequests`, `permissions`); `native/harness.json` holds everything above for it. The roleless child (`general`) takes `agents.general.mcp.servers` and the `general` section. The built-in default MCP config keeps only server definitions; a server the main session delegates carries `defaultActive: false` in its own entry. A saved profile hash includes the document's fields, so a changed capability is a new question for the user.
- **Read adapters (support period).** Your own profile files keep their front matter (`tools`, `model`, `catalog`, `skills`, `mcpDefer`), and an MCP config that still carries a per-agent `agents` map is still read for agents the document gives no MCP assignment. Both stay supported until conversion and export coverage exist; they are read only and never written, and no release removes them automatically. Removing one needs its own notice.

Still authored apart from the document: settings switches, MCP server definitions and agent switches written by hand in a profile. Agent fields other than `enabled` are edited in the `harness.json` file itself (validated when read; a malformed file is ignored whole); the catalog writes `enabled` and the tool sets and general defaults.

## Precedence across owners

Scope order is run > workspace > global > built-in, and each field follows this table. The documents carry agent switches and fields, tool sets and general defaults; descriptions, prompt files, lifecycle, skill allow lists and custom MCP server definitions are not in them yet.

| Field                                                 | Validated by                                                                             | Winner when sources disagree                                                                      |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Agent description, prompt files, execution, lifecycle | harness configuration                                                                    | Highest trusted scope                                                                             |
| Model tier and thinking                               | harness configuration; provider resolution stays with the unified provider configuration | Highest scope names the tier; provider config resolves it                                         |
| Tool sets and per-agent tools                         | harness configuration                                                                    | Highest scope, except host minimums (always present) and read-only roles (never gain write tools) |
| Skill allow, list, preload                            | harness configuration and `subagentMayUse`                                               | Highest scope may narrow; none may broaden past the skill's intrinsic audience                    |
| MCP server definitions                                | `packages/mcp`                                                                           | Existing MCP precedence; an Octocode-owned definition beats a foreign one                         |
| MCP assignment to agents                              | harness configuration                                                                    | Highest scope; the server must also be enabled and approved by its owner                          |
| Approval, trust, content review                       | Permission and review stores                                                             | Never configuration; a document cannot grant them                                                 |

Merge maps by stable id and explicit field; replace arrays whole. Missing inherits, an empty array is empty, and `enabled: false` is a retained override so a fallback never silently re-enables a resource. There is no profile-to-profile inheritance, only named tool sets.

## Decisions

**D1. One authored document per scope, referencing Markdown content.** Role metadata, general defaults and MCP assignments otherwise need separate edits; a resolved view alone would improve inspection and leave duplicate authoring. Rejected: one giant inline file holding server code and every skill body. Revisit only on real merge or size evidence, and any new format must keep one write authority.

**D2. Extend the existing configuration catalog and owner APIs.** The CLI and web already share `createConfiguration` and the MCP boundary is explicit; add a revisioned document store there. Rejected: a second registry, a second MCP client, a web-only writer.

**D3. Eligibility is separate from listing and loading.**

- `allow`: which eligible skills the agent may load or receive inlined.
- `list`: which allowed skills are advertised.
- `preload`: which allowed bodies load before work.

An advertised or preloaded skill must also be allowed. Migrated profiles use `allow: ["*"]` for compatibility with name-based loading; narrower lists are deliberate, reviewed policy changes. Rejected: treating `catalog` as an implicit allowlist, which would silently remove skills that load today.

**D4. Planned: a distinct execution QA contract through the existing agent engine.** Today's QA is a reviewer task, not an acceptance-test profile. Justified only if it beats a reviewer on requirement-to-evidence coverage; reject another agent loop or an automatic extra review per completion. The planned QA agent:

- Is opt-in, never an automatic extra pass; backlog review stays with the reviewer.
- Derives acceptance checks from the requirements and observable interfaces, and runs them only in an approved fixture or worktree.
- Makes no production edits and keeps existing assertions.
- Reports each case as passed, failed, blocked or untested, with its evidence; an exit code or a worker summary alone is not proof.
- Is judged on fixed fixtures (a happy path, a seeded integration failure, an unavailable dependency) against the reviewer on the same task, and dropped if it adds nothing.

## One writer, rollout and rollback

- One writable authority per scope. Old commands route to it. Never dual-write and never export lossily; export refuses fields the old format cannot represent.
- Edit flow: preview (scope, base revision, semantic before/after, affected agents, content hashes, effective timing), then approval, then lock, re-read, reject a stale preview, validate the whole candidate, atomic write, reconcile. Write success and activation success are separate outcomes.
- Backups before migration. A malformed document keeps the last valid generation and refuses writes to an invalid source.
- Shadow mode first: the bundled agents were resolved from the document and from the legacy sources and compared, prompt text included, before the legacy fields were removed; a recorded view of every bundled agent stays as a regression check.
- Pause rollout on any unauthorized capability gain, revived disabled resource, differing CLI/web definition, lost edit or unexplained prompt byte change. Do not improve a score by hiding unavailable resources or weakening eligibility.
- Keep old read adapters until conversion and export coverage exist; there is no automatic deletion (see the support period above).
- Rollback: put the removed fields back in a role file or the MCP config's map; the adapters read them for agents the document does not set, and a document entry overrides them.
- Existing children keep their captured instruction generation; later children use the refreshed one. Deferred tools stay callable when allowed, and a next-session change is never reported as an immediate stop.

The agent-facing `octocode-custom-harness` skill changes in the same change as the behavior it describes, so it names only destinations that exist: server registration through `octocode mcp add`, and agent assignment as `agents.<id>.mcp` in the scoped `harness.json`.

## Planned custom-harness slices

The first custom-harness slice (the `octocode-custom-harness` skill, approval protocol, shared global skills folder and control parity) has shipped. Later slices:

- **Continuous discovery.** After managed writes, a targeted invalidation refreshes skill and MCP inventory, with optional bounded watching. Today only a reload rediscovers resources. A no-op refresh must be stable, a deletion must remove visibility, and watchers close at session teardown.
- **Transactional approval.** A host-enforced proposal and apply step binds approval to exact content, paths and operations, with identity and version binding. Until then the protocol is prose plus existing controls (see [Execution and permissions](EXECUTION_AND_PERMISSIONS.md)).
- **Local-server manifest.** An optional versioned manifest, owned by `packages/mcp`, inventories unregistered local MCP server projects. Parsing is inert (no downloads, no processes), name collisions are reported and never override definitions, and it is not a second active configuration source. Choose the exact manifest only when implementing.

## Related

[Execution and permissions](EXECUTION_AND_PERMISSIONS.md) · [Subagents](../packages/coding-agent/docs/subagents.md) · [Skills](../packages/coding-agent/docs/skills.md) · [Features](FEATURES.md)
