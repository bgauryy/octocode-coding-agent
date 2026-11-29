# Custom harness skill review and creation trial

**Final independent assessment: 8.8/10 for the revised skill's authoring guidance. Ready for scoped local creation and testing; production host activation remains unverified.** This is an engineering judgment against the criteria below, not a measured autonomous-task success rate.

The independent baseline reviews rated instruction design 8.2/10, host fit 8/10 and a fresh proposal walkthrough 8/10. The final review rated the revised authoring skill 8.8/10 after reading every branch and starter asset. The revised flow removes unnecessary approval friction for read-only audits, improves prerequisite discovery, makes workspace controls explicit and includes a tested creation example. One generic child-skill routing defect remains outside this change.

## Scope and authorization

The user approved **Create and test** for the workspace `harness-audit` MCP server and companion skill, isolated execution tests, Yarn dependency changes and reviewed instruction fixes. Later direction requested a compact bundled server template with authoring tips as comments. No grant covered live server registration, security approval, enablement, agent assignment or global installation; none was performed.

| Criterion | Assessment |
|---|---|
| Trigger and first action | Clear create/review/refine/profile/remove coverage; the actual served summary retains the main intents. Read-only review now proceeds directly to inspection. |
| Capability choice | Reuse, skill, script, MCP, companion, refinement, disabling and removal are distinct choices. A recurring task alone does not justify another server. |
| User involvement | Context, goal, reason, justification, scope, checks and rollback precede changes. Exact prior approval covers its steps; additional authority is not inferred. |
| Prerequisites and portability | Existing installed authoring helpers are reused. Missing, disabled and excluded skills are distinguished. Universal OOTB authoring still depends on `octocode-skills` being available. |
| Lifecycle and controls | Creation is separated from registration/review/enablement/assignment. Workspace skill controls require `--local`; exact inventory IDs avoid name-collision guesses. |
| Execution evidence | Real MCP calls, invalid-input paths and cleanup were exercised. Model-driven Octocode activation and live web changes were not. |
| Context cost | Skill entry and branch bytes are measured separately. The new server's served declarations and instructions total 5,374 UTF-8 bytes in the recorded sample. This cost needs a recurring use case. |

## Findings and repairs

1. **Read-only review ambiguity — repaired.** The original mandatory proposal sequence could make an agent ask for creation approval merely to rate a skill. `SKILL.md` now routes authorized read-only inspection directly to verification. A fresh agent used that route and completed a companion review without requesting creation approval or mutating resources.
2. **Workspace disabling command — repaired.** The recommended workspace scope conflicts with an unqualified global disable command. `references/discovery.md` now requires inventory IDs and `--local` for project controls. The host adapter refuses global writes to project-owned skills in `configuration/adapters/resources.ts`.
3. **Prerequisite and proposal sequencing — repaired.** Relevant branch references must be read before the proposal. Known installed catalog/package locations can resolve an unadvertised prerequisite; intentional disabling/exclusion remains respected. Nested package membership, install hooks and root lockfile effects are planned before approval.
4. **Unrequested legacy scaffolder — repaired.** Legacy `create-server` instructions are conditional on the user's choice, rather than assuming every request selected that generator.
5. **Saved-capture shape ambiguity — repaired.** The companion now states the required initialize/discover and `toolsList[].result.tools` envelope. It does not invent missing handshake context from a bare tool list.
6. **Snapshot entry growth — repaired in the new server.** A file-only bound would permit arbitrarily many empty directories. Streaming directory traversal now caps all entries at 512 as well as 128 files, total bytes and depth. Boundary tests exercise the exact and excessive cases.
7. **Shutdown promise ownership — repaired in the new server.** Transport errors use the same guarded shutdown path; in-flight operations are settled in `finally` even if transport closing rejects.

## Open runtime defect: coordinator skill selection

**Priority: medium. Owner: child skill snapshot selection and inlining.**

Trigger: explicitly select `octocode-custom-harness` for a lean child, or include a coordinator skill in a child profile. The normal child catalog excludes `audience: coordinator`, but the explicit snapshot selector and inline paths filter only `disableModelInvocation`.

Evidence:

- `packages/coding-agent/src/octocode/skill/catalog.ts`: `refresh()` excludes coordinator skills for subagents.
- `packages/coding-agent/src/core/skill-resource-snapshot.ts`: `selectSkills()` rejects model-disabled skills but does not check audience.
- `packages/coding-agent/src/octocode/subagents/task-skills.ts`: `taskSkillText()` and `withRoleSkills()` inline without the coordinator filter.
- The independent source reproduction returned `{ audience: "coordinator", childCatalog: [], leanTaskIncludesCoordinatorSkill: true }`.

Impact: child routing differs by entry point, and a coordinator workflow can enter a child's context. This is **not a demonstrated permission escalation**: its instructions still require authorization. No host fix was folded into the approved instruction/example scope.

Smallest follow-up: reject explicit coordinator-only child selection and omit coordinator-only profile defaults consistently. Deciding checks: normal child catalog, named snapshot selection, lean inline task and role-profile inlining must agree, while coordinator sessions retain access.

## Created capability

Source: `.octocode/mcp/harness-audit/`; companion: `.octocode/skills/harness-audit/`.

| Tool | Operation | Boundaries |
|---|---|---|
| `review_skill` | Reuses the installed structural checker on an inert standalone snapshot. | Relative workspace input; no symlinks; no `--commands`; checker cannot read outside granted roots, write files or spawn children. |
| `measure_tool_contract` | Reviews a saved capture and reuses the installed MCP surface-size helper. | No connection to the captured server; shallow contract findings, explicit limitations, bounded JSON and output. |

Inputs are bounded to 256 KiB per file, 2 MiB per skill, 128 files, 512 entries and 12 directory levels. Captures permit at most 64 tools, 32 JSON levels and 16,384 nodes. Calls are limited to two concurrent operations, five seconds and 64 KiB of serialized structured results. Text content duplicates that result for compatibility, so total wire bytes are larger. Truncation is reported. Scratch snapshots are removed after settlement.

The project uses the root Yarn workspace and lockfile, with narrow ignore exceptions for the two approved source folders. No nested lockfile was created. Registry access failed with `ENOTFOUND`; the official server SDK 2.3.1 was instead selected explicitly from an existing installation. It is a pinned optional peer in the manifest because the CLI accepts that external installed location. The CLI checks its package identity/version and does not download at startup. Runtime prerequisites remain explicit, rather than claiming a clean-machine install was tested.

The existing helper scripts are trusted setup dependencies, supplied as launch paths. Their code may execute; reviewed skills and captured servers do not. This distinction is part of the launch approval and is documented in the server README.

## Measured usage

Environment: Node v26.4.0, server SDK 2.3.1, client SDK 2.4.0. A disposable SDK client launched the created server with an isolated home, called both tools, then closed it. No host registration changed.

| Observation | Result |
|---|---|
| Current custom-harness skill via `review_skill` | Completed; 0 errors, 0 warnings in the recorded run. |
| Companion via `review_skill` | Completed; 0 errors, 0 warnings in the recorded run. |
| Server's own served contract | 2 tools; no shallow-contract findings. |
| Cold client connection, one sample | 180.9 ms. |
| Saved-contract round trips, 20 sequential warm samples | p50 1.94 ms; p95 2.95 ms. |
| Tool definition bytes | 4,973 UTF-8 bytes, including input/output schemas. |
| Server instructions | 401 UTF-8 bytes. |
| Combined served surface | 5,374 UTF-8 bytes. |

These observations do not establish faster reviews, better model decisions, token savings, cache improvements or CPU/RSS behavior. No direct-script baseline or paid model evaluation was run. The saved capture is an SDK-client projection of served instructions and `tools/list`, not a raw wire trace. A separate raw stateless smoke exercised `server/discover` and `tools/list` without sending initialize, followed by clean EOF.

Detailed local evidence is under `.octocode/agent/tmp/custom-harness/`, including `usage-measurements.json`, `created-server-surface.json` and `audit-tests.log`.

## Starter template decision

Use **one small server source file plus a pinned manifest and smoke test**. Keep server instructions, tool description, concise input/output schemas, effect annotations and a small handler adjacent. Put authoring tips as comments beside those decisions: recognizable task triggers, field units/bounds, bounded results, appropriate error handling, cancellation propagation, efficient implementation and protocol-only stdout.

Keep the companion `SKILL.md` separate: it explains discovery, workflow, judgment and recovery; its text is not server code. Do not merge the audit server's filesystem snapshot, subprocess boundary and contract analysis into one file. Those responsibilities need separate tests and exceed the repository's per-file limit when combined.

The implemented starter is under `octocode-custom-harness/assets/mcp-stdio-v2/` and is reached from the MCP development reference. Its harmless example measures UTF-8 text bytes. It uses normal official SDK imports and does not copy the audit server's exceptional installed-SDK loader or its domain validators. A template is copied only into an approved destination; comments do not grant installation or activation authority.

Template acceptance: a copied standalone source bundle, supplied its declared pinned dependencies, serves and validates a real tool; invalid inputs are refused; cancellation preconditions and clean shutdown are checked; no author-checkout source imports, downloads, registration or host mutation occur. A clean registry installation and long-running cancellation remain separate checks when the example has no long-running operation.

The copied starter passed **5/5 tests**, independently rerun by the coordinator: inert import/pre-aborted work, real valid/invalid calls and UTF-8 results, legacy initialization, modern stateless discovery/listing, clean EOF and help. Its three files were byte-identical to the canonical assets (server 4,420 bytes, manifest 475 bytes, tests 5,384 bytes). Tests used Node 26.4.0 and locally installed pinned dependencies linked into the isolated copy. The declared Node 24.15 minimum and clean registry installation remain unverified.

Final structural measurements: custom-harness description 181 bytes, entry 3,781 bytes, routed Markdown 17,628 bytes; companion description 172 bytes and entry 3,989 bytes. The template source and tests are separate conditional assets, not part of those Markdown totals. These byte counts do not establish activation quality or token savings.

## Verification and unchecked scope

- The created audit server's **32 Node tests passed**, with no skips: contract cases, file and directory limits, traversal/symlinks/FIFOs, actual stdio calls, strict inputs, Node read/write/spawn permissions, output flooding, concurrency, cancellation, timeout, active-call shutdown and cleanup.
- Changed-source formatting and focused lint passed. Repository TypeScript typecheck and documentation-link check passed.
- Both skills passed the structural checker with no errors or warnings. The companion's final capture-format clarification was checked again after the usage sample.
- The final independent review found no material source defect in the authoring guidance or commented starter. Its residue scan covered 9 authored files with no findings. This does not supersede the separate host-routing defect or unchecked deployment behavior.
- Main and child prompt contexts were regenerated and inspected. The intended route remained in the main prompt. Local API socket startup was denied, so this is capture evidence, not a live transport or UI claim.
- Focused host Vitest was blocked before execution by `spawn EPERM` for `ps` in shared test setup. No guard was removed.
- The full-check queue was cancelled after another session acquired the host lock. Full check and full e2e remain outstanding. No unrelated process was stopped.
- Saved source is not live activation. The current workspace has no new `mcp.json` registration. Model-driven skill selection, target-host content approval, assignment and command/web activation remain unchecked.
