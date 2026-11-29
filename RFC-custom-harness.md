---
status: Proposed; initial prompt, skill and shared skill discovery implemented
question: How should Octocode help users create and maintain reusable local capabilities while keeping users in control?
---

# RFC: Custom skills and local MCP servers

Ship `octocode-custom-harness` as a coordinator skill and a short main-agent prompt route. When repeated work or future agents would benefit from a durable capability, the agent investigates existing tools, explains the context and value, and asks the user to approve a concrete change. After approval it creates or refines the capability, validates it and reconciles discovery. The same flow covers disabling and removal.

The first slice uses the existing skill loader, MCP registration, security review, configuration controls and reload lifecycle. It adds the requested global custom-skill folder. Continuous directory reconciliation and a host-enforced proposal/apply transaction are later slices, not claims about the current implementation.

## Context, goal and justification

Repeated commands, repository checks and multi-step workflows can consume time and context on every session. Future agents need durable instructions and callable operations, including their constraints and verification steps. Rebuilding these ad hoc loses the reason for the design and makes failures difficult to compare.

The goal is a capability that solves a demonstrated recurring need and remains understandable, discoverable, testable and removable. The user controls its scope, dependencies, access and lifecycle. Success is reduced repeated work with equal or better task outcomes, not a larger tool catalog.

| Situation | Preferred response | Why |
|---|---|---|
| An existing capability solves the task | Reuse it | No additional maintenance or context cost. |
| The repeatable part is judgment, instructions or domain knowledge | Custom skill | Load instructions only when relevant. |
| The operation is deterministic and already fits a command | Script or existing command | Avoid a process and protocol without a demonstrated benefit. |
| Several sessions/agents need typed executable operations | Local MCP server | A discoverable, validated interface can replace repeated command construction and parsing. |
| A workflow orchestrates several local MCP tools | Server plus a companion skill, if justified | Code owns execution; the skill owns the workflow decisions. |
| An existing tool is confusing, slow, redundant or obsolete | Refine, consolidate, disable or remove it | A new capability is not the only useful outcome. |
| Work must happen at a future time | Existing scheduler | A server is not a scheduling mechanism. |

Each proposal needs concrete evidence: repeated calls, recurring errors, user requests, repeated explanation or a planned future consumer. Estimated savings remain estimates until measured against the previous workflow.

## Existing implementation and gaps

| Area | Evidence in the working tree | Consequence |
|---|---|---|
| Policy assembly | [section map](packages/coding-agent/src/octocode/native/prompts/sections/index.md), [policy renderer](packages/coding-agent/src/octocode/native/prompts/policy.ts), [lean renderer](packages/coding-agent/src/octocode/native/prompts/lean.ts) | One Markdown chunk can route full and lean main sessions without adding instructions to children. |
| Built-in skills | [native skill discovery](packages/coding-agent/src/octocode/skills.ts), [catalog](packages/coding-agent/src/octocode/skill/catalog.ts) | A skill under native/skills ships with the application; coordinator metadata keeps it out of child catalogs. |
| Skill authoring | The Octocode collection provides `octocode-skills` | Load it before creating/refining a skill. If the collection is missing, report the dependency and obtain approval to make it available. |
| Global paths | [state paths](packages/coding-agent/src/storage/state-paths.ts), [Octocode discovery](packages/coding-agent/src/core/discovery/vendors/octocode.ts) | Before this change, default global skill discovery resolved the agent home's `~/.octocode/octocodecode/skills`; the requested shared `~/.octocode/skills` needs an explicit source. |
| Resource refresh | [resource loader](packages/coding-agent/src/core/resource-loader.ts), [discovery service](packages/coding-agent/src/core/discovery/service.ts) | A new reload re-discovers resources. There is no continuous directory watcher. |
| Child inheritance | [skill resource snapshot](packages/coding-agent/src/core/skill-resource-snapshot.ts), [skill catalog](packages/coding-agent/src/octocode/skill/catalog.ts) | Children consume captured inventories; changing disk files does not authorize injecting new instructions into a running child. |
| MCP configuration | [config paths](packages/mcp/src/paths.ts), [Add MCP](packages/mcp/src/add.ts) | Existing config files are authoritative. Saving a definition leaves it disabled and unassigned; a source directory is not registration. |
| MCP lifecycle | [MCP API](packages/mcp/src/api.ts), [manager tool](packages/mcp/src/manage-tool.ts) | Connection, discovery, activation and shutdown stay in the MCP package. |
| Content review | [skill review](packages/coding-agent/src/core/skill-review.ts), [guard records](packages/coding-agent/src/octocode/guard/store.ts) | New/changed custom content must retain existing review and trust checks. Proposal approval does not replace them. |

## User flow and approval

```mermaid
flowchart TD
    Need["Recurring need or maintenance request"] --> Inspect["Inspect existing capabilities"]
    Inspect --> Decision{"Change justified?"}
    Decision -->|No| Reuse["Reuse current workflow"]
    Decision -->|Yes| Proposal["Context, goal, reason and justification"]
    Proposal --> Approval{"User approves scope?"}
    Approval -->|No or pending| Hold["Keep proposal; no mutation"]
    Approval -->|Yes| Apply["Create, refine, disable or remove"]
    Apply --> Validate["Validate behavior and cost"]
    Validate --> Result{"Checks pass?"}
    Result -->|No| Recover["Preserve working version; report blocker"]
    Result -->|Yes| Discover["Refresh authorized discovery and activation"]
    Discover --> Verify["Verify current and future consumers"]
```

Before the first effect, present:

1. **Context:** the actual workflow and affected workspace/consumers.
2. **Goal:** the observable result and representative task.
3. **Reason:** the repeated cost, failure or missing capability.
4. **Justification:** reuse/script/skill/server alternatives, expected benefit and maintenance cost.
5. **Scope:** exact action, names and paths, workspace/global, interface changes and callers.
6. **Effects:** dependencies/downloads, code/configuration writes, test execution, access, registration, activation and deletion where applicable.
7. **Checks and recovery:** acceptance criteria, baseline, rollback and remaining decisions.

Read-only research and proposal drafting can proceed. Creating a target directory, running a scaffolder, installing dependencies, editing a capability, changing configuration or deleting files requires the user's authorization for that scope. A specific instruction approving the same concrete change counts; do not ask again for covered steps. Silence and broad goals do not count.

An approval may cover several listed phases, including isolated tests. Creation alone does not authorize trust grants, activation, global installation, broader filesystem/network access or removal of an existing capability. The agent reports design decisions, implementation completion, validation and discovered state; it returns for a new decision when the material scope changes. Headless work without a recorded grant stops at a proposal.

The initial slice expresses this protocol through prompts and the skill, backed by the existing file/configuration/permission controls. It does **not** add a universal host-enforced gate for every possible shell write. A later transaction can bind authorization to exact content, paths and operations; do not describe prompt compliance as that guarantee.

## Storage and compatibility

`<WORKSPACE>` means the selected repository/workspace root; `<GLOBAL>` means the user's home for these default paths.

| Artifact | Workspace | Global default |
|---|---|---|
| Local server project | `<WORKSPACE>/.octocode/mcp/<server-folder>/` | `<GLOBAL>/.octocode/mcp/<server-folder>/` |
| Custom skill | `<WORKSPACE>/.octocode/skills/<skill-folder>/SKILL.md` | `<GLOBAL>/.octocode/skills/<skill-folder>/SKILL.md` |
| MCP registration | `<WORKSPACE>/.octocode/mcp.json` | `<GLOBAL>/.octocode/mcp.json` |

Use workspace scope for repository-specific work. Global scope is a deliberate choice because other workspaces can consume it. Resolve effective homes and canonical paths before approval, reject traversal/symlink escapes, and never overwrite an existing directory implicitly.

`OCTOCODE_HOME` relocates shared custom skills to `<OCTOCODE_HOME>/skills` and the proposed server source home to `<OCTOCODE_HOME>/mcp`; do not append a second `.octocode`. Preserve `OCTOCODE_CODING_AGENT_DIR` and the existing MCP path resolver. Inspect the effective registration destination instead of hardcoding it.

Shared global skills are additive. The selected agent directory and existing Octocode home skills retain precedence over the new shared folder; workspace precedence and explicit path choices remain unchanged. Preserve the legacy home even when the session selected another agent directory. Do not migrate files automatically. Report a shadowed skill's winning canonical path so the agent does not edit the wrong copy. The shared folder follows `OCTOCODE_EXTRA_SKILLS` and child snapshot rules; an explicit `OCTOCODE_HOME` does not fall back to the default shared root.

Local MCP source and runtime registration remain separate. The first slice does not scan arbitrary source projects for executables. An approved creation workflow registers a built server using the existing Add MCP surface, then separately resolves review, enablement and agent assignment according to the approved scope. No folder scan installs dependencies or starts a server.

## MCP scaffold decision

The requested command is:

```sh
npx @modelcontextprotocol/create-server <project-name>
```

Run it only after approval, from the selected `.octocode/mcp` parent, with a reviewed version and a fresh target. The [publisher repository](https://github.com/modelcontextprotocol/create-typescript-server) is archived and the [package listing](https://www.npmjs.com/package/@modelcontextprotocol/create-server) marks the package deprecated. It is therefore a legacy option, not an unqualified default.

Prefer a minimal scaffold based on the [official server guide](https://modelcontextprotocol.io/docs/develop/build-server) and [official TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk), using versions compatible with the installed host. Explain this choice in the proposal and obtain approval. If the user chooses the legacy generator, inspect and update the generated SDK usage before activation. Do not silently run a different generator.

Respect repository package-manager and lockfile policy. Here Yarn owns the lockfile; inspect generator hooks and lockfile behavior before running it. Pin dependencies and build during approved installation/update, not on every server launch. Prefer local stdio; HTTP, authentication and remote deployment require their own justified scope.

## Skill and MCP quality contract

Skill authoring begins with `octocode-skills`: search existing ownership, define real and neighboring requests, keep the entry concise, route independent details to shallow references, and validate the standalone bundle. A companion skill describes workflow and prerequisites; it does not copy every tool schema or grant access to its server.

For MCP, review these surfaces together:

| Surface | Required behavior |
|---|---|
| Instructions | State purpose, scope, prerequisites and workflow; exclude live task data and secrets. |
| Tool descriptions | Distinguish task triggers, effects and returned evidence. |
| Schemas | Validate inputs, bounds, units, defaults, enums and structured outputs; maintain stable names or provide migration. |
| Implementation | Separate domain logic and transport, propagate cancellation, enforce deadlines/access, bound concurrency/caches/output and clean up resources. |
| Failure | Preserve actionable errors, partial-result semantics and mutation idempotency; never return false success. |
| Transport | Keep stdio stdout protocol-only; log on stderr without credentials. |
| Management | Inspect, register, review, assign, enable, restart, disable, unregister and remove through existing owners. |
| Profiling | Compare cold/warm latency, CPU, memory, event-loop delay, I/O, output size and agent context cost on the same workload. |

Tool annotations describe effects; they do not enforce authorization. The host must not rewrite external server descriptions or schemas. With permission, improve an owned custom server at its source and refresh its catalog.

## Discovery throughout the lifecycle

Disabling is a first-class user action, separate from deletion. A disabled skill/server stays visible in management inventory with its scope, canonical source, effective state and application timing. Do not re-enable it to satisfy a workflow. Source projects that have never been registered are not represented as active servers.

| Capability | Terminal command or picker | Web Settings | Application timing |
|---|---|---|---|
| Bundled workflow skill | `/settings disable skill:octocode-custom-harness`; `enable` restores it; `/harness skills` lists it | Harness → Skills, filter by name, Turn off/on | Global switch; `/reload` updates the session. |
| Custom skill | `/settings list skill`, then disable/enable its exact id; `--local` for workspace scope | Harness → Skills, appropriate scope | `/reload`; retain content review and collision rules. |
| MCP server | `/settings disable mcp:<server>` or `/mcp` controls | Harness → MCP servers | Live terminal owner applies a switch immediately; file-only/daemon writes affect new sessions. |
| One MCP tool | `/mcp` → server → Tools → tool → hidden; remove the pin to inherit again | Tools → server → tool → Hidden/No pin | Next session; do not misrepresent a saved pin as immediate revocation. |

Both command and web switches use the same configuration catalog and adapters. Core skills remain globally switchable; custom workspace skills support workspace controls. Published read-only pages cannot save. A disconnected server may list only known/pinned tools and must explain the incomplete catalog; never launch it merely to populate the UI without authorization.

The web Tools panel must reload its inventory when the host API becomes available after initial render, as well as when the workspace or reload key changes. A regression test covers that connection transition and preserves the Hidden control for MCP tools.

| Event | Initial behavior | Later improvement |
|---|---|---|
| New skill | Reload, security review, verify catalog and canonical path | Targeted rescan after an approved managed write. |
| Edited skill | Reload; changed content needs review again | Diff and review status linked to the changed version. |
| Renamed/deleted skill | Reload; inspect collisions and fallback winner | Explicit invalidation and stale-reference diagnostics. |
| New MCP project | Register definition disabled/unassigned | Inventory of unregistered local projects, without execution. |
| Changed MCP code/contract | Validate, approved restart, refresh tools/list and instructions | Versioned catalog replacement at a safe boundary. |
| Disabled/removed MCP | Coordinate consumers; disable/unassign, stop, remove approved definition/files; verify calls rejected | One managed apply operation with rollback. |
| New child/session | Persist approved configuration; refresh parent before spawning | Generation identifiers and provenance in diagnostics. |
| Existing child | Keep its captured skill inventory; coordinate continuation/restart | Explicit coordinator-controlled refresh only if required. |

Avoid per-request recursive scans and automatic prompt churn. Future watching should debounce events, exclude dependencies/build outputs, detect relevant content changes, and publish a new snapshot only at an idle boundary after review. A no-op refresh must leave schema ordering, descriptions and prompt bytes unchanged. Approval and content versions must be rechecked immediately before applying changes.

Do not treat MCP resource-list or tools-list notifications as a filesystem discovery API. The MCP package owns negotiated catalog changes; the skill loader owns on-disk SKILL.md discovery. Preserve cancellation and settle in-flight operations on replacement/removal. A nested workspace launch needs explicit verification because skill ancestor lookup and MCP config lookup currently differ.

## Delivery plan and ownership

| Slice | Change | Owner | Acceptance |
|---|---|---|---|
| 0: Guided workflow | Main/lean-main policy route; bundled coordinator skill; authoring, approval, lifecycle and profiling references | Native prompts and skills | Rendered main contexts include the route, children do not; skill bundle validates. |
| 0: Shared skill discovery | Add `~/.octocode/skills` while keeping old paths, overrides, review and reload behavior | Core discovery and storage path helpers | Isolated tests cover collision precedence, explicit homes, child/extra-skill controls and add/edit/remove reloads. |
| 0: Existing MCP integration | Use supported registration, review, enablement and assignment from the skill | Existing MCP API and application configuration surfaces | Saved projects are not represented as active until the host confirms usability. |
| 1: Managed proposals | Typed create/update/remove proposal with names, paths, effects, content/config versions and accepted action set | Serializable contracts; application service; existing permissions | Reject stale or broadened proposals; a pending/declined proposal performs no mutation. |
| 1: Controlled apply | Stage, validate, preserve recovery state, write approved files/config and report outcome | Application orchestration; MCP lifecycle remains in packages/mcp | Concurrent writes preserve unrelated entries; failure restores the previous usable state or reports exact partial effects. |
| 2: Continuous discovery | Targeted invalidation after managed writes; optional bounded watching | Core resources for skills; MCP owner for server inventory/catalog | No-op refresh is stable; deletion removes visibility; watchers close on session teardown. |
| 2: Local project inventory | Optional versioned manifest for unregistered server projects | MCP package, exposed through its API | Parsing is inert; no downloads/processes; collisions are reported rather than silently overriding definitions. |
| 3: Measured improvement | Repeatable fixtures and profiling reports; adjust descriptions/schema only from evidence | Testkit adapters and existing profiler/debugging surfaces | Correctness and permission behavior hold while measured workflow cost improves. |

Do not introduce a second MCP registry or connection manager, app policy in agent/ai, authorization in webview, or database access outside the DB API. Share application behavior between terminal and web; future contracts carry serializable data, not executable callbacks.

## Verification and measurement

| Case | Expected evidence |
|---|---|
| Repeated checks, no scope approval | Proposal with alternatives and scope question; no scaffold/config effects. |
| Explicitly approved workspace skill | Load authoring skill, create only the approved folder, validate, review and verify discovery. |
| One-off request | Complete it without unsolicited persistent capability creation. |
| User declines creation/update/removal | No target/config mutation; continue with existing tools if possible. |
| Missing octocode-skills | Report prerequisite; no silent installation or unreviewed substitute. |
| Legacy generator chosen | Explain status, pin reviewed version, inspect output and validate against current host. |
| Global/shared/legacy collision | Same canonical winner in listing and loader; no automatic migration. |
| New or edited unreviewed skill | Not loadable until content approval; fresh reload sees approved version. |
| Skill/server removal | Inventory refreshed, stale call rejected, active work reconciled, no orphan process, rollback available. |
| Concurrent config update | Unrelated definitions/control overrides survive; stale approval cannot overwrite another writer. |
| Child started before/after refresh | Earlier child remains on its captured inventory; later child inherits refreshed approved skills. |
| MCP schema/error/cancellation | Protocol-level test verifies outputs and cleanup, not only handler unit tests. |

Measure before/after on identical fixtures: successful task completion, tool calls/retries, corrections, wall time, cold startup, warm p50/p95, CPU, peak RSS/heap, event-loop delay and result bytes. Count skill listing, activated body, server instructions, descriptions and schemas separately. Record tokenizer and sample count if reporting tokens or percentiles. Never call character savings a measured cache-hit improvement.

Acceptance targets belong to each approved proposal. Minimum gates are no unauthorized effects, no access broadening, preserved task correctness, bounded resources and no discovery regressions. For performance work, state a workload-specific target before running; reject an optimization that hides errors or harms correctness. No paid model evaluation is implied by this RFC.

Repository verification: format changed source; run focused discovery, native-skill, policy and prompt-size tests; generate and inspect agent prompts; run `yarn run check`; run the free full e2e suite after this wave. Respect the host full-run lock and preserve unrelated work. Record blocked/skipped checks explicitly.

## Risks and open decisions

- **Approval friction:** bundle concrete related actions in one proposal; request another decision only for material expansion or a separately required host gate.
- **Prompt compliance versus enforcement:** slice 0 is guidance plus current host controls. A transactional approval mechanism is a separate implementation, with identity/version binding and no shell bypass claims.
- **Catalog growth:** prefer reuse and removal; load the skill body on demand and assign custom servers only to consumers that need them.
- **Global bleed and collisions:** workspace by default, explicit global authorization, retained precedence and visible winning paths.
- **Supply-chain/stale scaffolds:** reviewed, pinned sources; no unapproved install hooks or activation of deprecated templates.
- **Refresh races:** immutable child inventories, stable request boundaries and preserved in-flight cleanup; do not replace a running process just because a file watcher fired.
- **Deletion damage:** inspect consumers and fallback winners, separate disabling from permanent deletion, retain user data and recovery material.
- **Manifest choice:** decide the exact optional local-server manifest only when implementing inventory; do not invent a second active configuration source in slice 0.

## Implementation checklist

- [x] Add main and lean-main prompt routing, without child policy growth.
- [x] Add the bundled `octocode-custom-harness` coordinator skill and conditional references.
- [x] Require context, goal, reason, justification and scoped user approval across creation/update/removal.
- [x] Route skill authoring through `octocode-skills` and explain the missing-dependency case.
- [x] Document both requested workspace/global directory families and generator status.
- [x] Add shared global skill discovery while preserving existing locations and controls.
- [x] Add focused discovery/reload regression cases and update the native skill inventory expectation.
- [x] Check command/web configuration parity, add coverage for switching the new and shared custom skills, and fix web tool loading when its host API arrives after render.
- [ ] Complete runnable focused tests, prompt capture, repository checks and e2e; record environment blockers.
- [ ] Implement managed proposal/apply authorization and continuous discovery as separate approved slices.

## Verification record for the initial slice

| Check | Result |
|---|---|
| TypeScript typecheck | Passed with `yarn tsc --noEmit`. |
| Changed-file formatting and lint | Passed. |
| octocode-skills structural/route checker | No errors or warnings; all required references are inside the skill bundle. |
| Independent workflow walkthrough | Proposed a workspace skill for repeated repository checks, rejected an unjustified MCP server and stopped before mutation pending scope approval and authoring prerequisites. This is not a target-host activation benchmark. |
| Direct discovery smoke | Passed for shared/legacy roots, collision precedence, extra-skill and child suppression, explicit home and removal. |
| Isolated command/web control smoke | Passed: the new core skill is listed, can be disabled from the web API, is then excluded by the resource loader, and can be re-enabled through the command catalog. Shared custom skills remain listed and can be disabled without deleting their files. |
| Prompt capture | Generated and inspected main/child contexts. The environment refused the local API socket, but the scripted prompt capture completed; this does not validate live MCP transport. |
| Prompt cost | The main-only policy adds 613 bytes; the served skill listing adds 128 bytes. Budget changes cover those exact additions, retain prior headroom and leave child limits unchanged. |
| Web bundle and documentation links | Generated the web bundle; freshness and documentation-link checks passed. |
| Focused Vitest suites | Blocked before test execution: the environment rejects `ps` with `spawn EPERM` in shared test setup. No test or setup guard was disabled. |
| `yarn run check` and full e2e | Another session holds the host full-run lock. The queued check was cancelled; full e2e was not started. Both remain outstanding. |

Rerun the focused discovery, native skill/harness, policy/prompt and web component tests in an environment that permits the existing test setup; then run check and full e2e when the host lock is free. The added web component regression has typechecked but has not executed in Vitest here.

## Follow-up: independent review and approved creation trial

The [custom harness review](REVIEW-custom-harness.md) records independent ratings, repaired instruction ambiguities, the approved workspace `harness-audit` MCP server and companion, and the bundled commented starter. The created server passed 32 focused Node tests; the copied starter passed 5. Neither server was registered or enabled in a live host. The report also files the coordinator-only child-selection inconsistency with its trigger, owning code and deciding follow-up checks. Repository-wide verification and model-driven activation remain explicitly outstanding.
