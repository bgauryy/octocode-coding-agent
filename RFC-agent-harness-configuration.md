---
status: Proposed
question: How should Octocode configure every agent's description, prompts, skills, tools, MCP assignments and harness controls from one authoritative configuration?
---

# RFC: Unified agent and harness configuration

Adopt one `harness.json` document per configuration scope and one resolver that produces the effective definition of every agent. Put agent descriptions and capability assignments in that document. Runtime, terminal, web and generated documentation consume the resolved definition. Preserve the existing permission, resource and MCP owners.

## Summary

The configuration is currently spread across role frontmatter, general-child defaults, shared tool lists, MCP agent mappings and settings switches. The application already has a shared configuration catalog, so this proposal extends that owner rather than introducing another management system.

The deliverables are: a complete agent registry including main and general; explicit skill eligibility, listing and preloading; centrally configured MCP bindings and resource switches; matching CLI/web inspection and edits; an optional execution-focused QA profile; and a migration that removes duplicate first-party configuration.

Fix the confirmed coordinator-only skill bypass first. Then migrate configuration without changing existing agent behavior. Introduce narrower capability policies and QA as explicit, reviewed changes after compatibility is demonstrated. This RFC proposes implementation; it does not install an agent, migrate settings, grant trust or activate a server.

## Problem and context

The following sources were inspected in the working tree based on commit `60ffa2be17b10809387fb0fbb09a02034ff2d85d`. The tree contains concurrent staged and unstaged work; these links describe the inspected working tree, not an assertion that every change is in that commit.

| Current owner                                                                                                                                                                                                                        | What is configured there                                                                                         | Consequence                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| [Role loader and AgentProfile](packages/coding-agent/src/octocode/subagents/profiles.ts#L31), with six Markdown files in `native/agents/`                                                                                            | Role descriptions, body prompts, model, tool selectors, skills, catalog, permission requests and lifecycle flags | A good per-role source exists, but main and general are not represented the same way.                                                    |
| [General defaults](packages/coding-agent/src/octocode/subagents/general-defaults.ts#L9)                                                                                                                                              | General child's listed skills and MCP deferral                                                                   | Changing the default child requires editing TypeScript.                                                                                  |
| [Shared child tools](packages/coding-agent/src/octocode/subagents/core-tools.ts#L6)                                                                                                                                                  | Shared tools, lean minimum and MCP tool additions                                                                | A profile's authored tool list is not its complete effective tool set.                                                                   |
| [Default MCP configuration](packages/mcp/src/default_mcp_config.json)                                                                                                                                                                | Server presets and separate per-agent assignments                                                                | Role configuration and MCP bindings have different authoring locations.                                                                  |
| [Prompt section map](packages/coding-agent/src/octocode/native/prompts/sections/index.md)                                                                                                                                            | Shared policy composition and main/child conditions                                                              | Main behavior is assembled separately from role definitions. Shared policy remains a legitimate separate implementation owner.           |
| [Skill catalog](packages/coding-agent/src/octocode/skill/catalog.ts#L52)                                                                                                                                                             | Coordinator audience filtering and role listing                                                                  | `catalog` is a display filter; other eligible skills remain loadable by name. Workspace/global skills bypass the bundled listing filter. |
| [Task skill injection](packages/coding-agent/src/octocode/subagents/task-skills.ts#L52), [snapshot selection](packages/coding-agent/src/core/skill-resource-snapshot.ts#L284)                                                        | Explicit task skills and role/lean inlining                                                                      | These paths do not apply the catalog's coordinator-only audience rule.                                                                   |
| [Configuration catalog](packages/coding-agent/src/configuration/index.ts), [resource adapter](packages/coding-agent/src/configuration/adapters/resources.ts), [MCP adapter](packages/coding-agent/src/configuration/adapters/mcp.ts) | Common operation routing, with several underlying write destinations                                             | Reuse this facade; changing the UI alone would leave the configuration scattered.                                                        |
| [Web harness adapter](packages/coding-agent/src/octocode/web-daemon/harness-config.ts), [view contracts](packages/contracts/src/harness-config.ts)                                                                                   | Existing switches, source scope and `appliesWhen`                                                                | CLI/web already share useful infrastructure, but there is no complete resolved per-agent capability view.                                |
| [QA runner](packages/coding-agent/src/octocode/subagents/qa-review.ts#L125), [QA task prompt](packages/coding-agent/src/octocode/native/prompts/subagent/qa-review.md)                                                               | Backlog QA invokes `reviewer` with a dedicated task prompt and review skill                                      | QA exists as a review workflow; no bundled execution-focused `qa` profile exists.                                                        |

A read-only reproduction loaded the native `octocode-custom-harness`, captured its resource snapshot, selected it explicitly and called the real catalog and prompt-building functions through the repository's source resolver:

```json
{
	"audience": "coordinator",
	"childCatalogCount": 0,
	"explicitSelectionAccepted": true,
	"leanInline": true,
	"roleInline": true
}
```

The observed failure is instruction exposure through selection/inlining. It does not demonstrate a permission escalation. Fork, resume and compaction need additional coverage; they are not claimed as independently reproduced failures here.

## Goals and scope

- One authoritative authoring location for each agent's description and configuration, including main, general and QA.
- One effective capability definition shared by prompt assembly, dispatch, discovery, CLI, web and documentation.
- Precise distinction between a skill being allowed, listed and preloaded; apply audience restrictions on every delivery path.
- Preserve project trust, content review, scoped approvals, disabled state, configuration precedence and the MCP package boundary.
- Preserve existing behavior during migration except for the explicitly corrected audience bypass.
- Keep prompt text in Markdown and implementation in its owning package, referenced from configuration.

The scope includes agent configuration, skill/source switches, MCP server configuration and assignments, native tool selection/exposure, and existing harness/plugin/hook/extension enablement switches. Credential stores, model catalogs, transcripts, databases, hook implementation bodies and unrelated editor/UI preferences retain their existing owners. They are referenced or surfaced where relevant, not copied into this document.

Automatic filesystem watchers, automatic capability creation and unrequested paid evaluations are outside this RFC. The custom-capability proposal and approval workflow remains the one in [RFC-custom-harness.md](RFC-custom-harness.md).

## Review outcome and relation to other work

Review on 2026-11-29 changed the scope of this RFC:

- **T1 is shipped, outside this RFC.** `core/skills/eligibility.ts` (`subagentMayUse`) is applied by `withRoleSkills` and `taskSkillText`; named selection in `captureSkillResourceSnapshot` refuses a coordinator skill with an actionable error; the catalog already filtered it. Regression test: `test/skill-resource-snapshot.test.ts` ("never delivers a coordinator-only skill…"). The richer decision-with-reason API below remains part of T2 and must reuse this predicate. Fork/resume/restoration filtering is not yet covered and stays in T4.
- **QA (F5, T7, V10, D4) moves to its own proposal.** It neither depends on nor unblocks central configuration. The design notes below are retained as input for that proposal only.
- **Global home consolidation is out of scope.** This RFC reads `harness.json` from the existing agent home (`config.ts`) and the existing workspace `.octocode/`. Merging the agent home and shared root is a data migration that needs its own design, backup and rollback.
- **Provider configuration is separate.** The unified provider config epic (backlog B241, `UNIFIED-CONFIG.md`) owns providers, models and auth. `harness.json` owns agents, skills, tool sets and MCP assignments; it references model tiers by name and never stores provider settings. Both documents use the same configuration catalog and writer (D2), so there is one write path even with two files.
- **Related bugs fixed in the same wave or tracked:** QA reviewer refused tasks quoting `report:<name>` (B310, fixed: host-written QA tasks no longer resolve references); read-only roles receive the write-capable file schema (B312) and browser lacks `skill` (B313) are exactly the per-role tool drift T4 removes, and are tracked under this RFC's epic.

### Cross-owner precedence

| Field | Owner that validates | Winner when sources disagree |
| --- | --- | --- |
| Agent description, prompt files, execution, lifecycle | `core/harness-config` | Highest trusted scope (run > workspace > global > built-in) |
| Model tier and thinking | `core/harness-config`; provider resolution stays with B241 | Highest scope names the tier; provider config resolves it |
| Tool sets and per-agent tools | `core/harness-config` | Highest scope, except host minimums (always present) and read-only roles (never gain write tools) |
| Skill allow/list/preload | `core/harness-config` + `subagentMayUse` | Highest scope may narrow; no scope may broaden past the skill's intrinsic audience |
| MCP server definitions | `packages/mcp` | Existing MCP precedence; an Octocode-owned definition beats a foreign one |
| MCP assignment to agents | `core/harness-config` | Highest scope; the server must also be enabled and approved by its owner |
| Approval, trust, content review | Permission and review stores | Never configuration; a document cannot grant them |

## Prerequisites

| ID  | Requirement                                                                               | Deciding check                                                                                              | Owner                   |
| --- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ----------------------- |
| P1  | Acceptance of this design and authorization for implementation/migration                  | Approved implementation scope records files, global/workspace effects and activation exclusions             | Maintainer/user         |
| P2  | A fresh baseline of profiles, effective tools, skills, MCP bindings and generated prompts | Capture the current worktree after concurrent changes settle; retain source provenance and compare fixtures | Coding-agent maintainer |
| P3  | An isolated verification environment with the repository's supported Node/Yarn setup      | Tests can inspect their own processes, use temporary homes and acquire the shared full-run lock             | Verification owner      |

## Entities and flows

| Entity                          | Proposed owner and location                                                     | Role and relationship                                                                                                              |
| ------------------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `HarnessDocument`               | New `core/harness-config/`; authored built-in document at `native/harness.json` | Versioned configuration containing agent entries, reusable tool sets, resource controls and MCP configuration references/overrides |
| `AgentSpec`                     | An `agents.<id>` entry in the document                                          | One description, prompt references, execution mode, model policy, skills, tools, MCP assignments, permissions and lifecycle        |
| `ResolvedAgentSpec`             | New `core/harness-config/resolve.ts`                                            | Immutable effective result with provenance, generation and capability decisions; consumed by every first-party interface           |
| Prompt and skill sources        | Existing `native/agents/*.md`, `native/prompts/`, skill folders                 | Referenced content; role Markdown loses duplicated configuration frontmatter after migration                                       |
| MCP definitions and connections | Existing MCP public API and package internals                                   | MCP owner validates server sections and owns connections, review, tool contracts and shutdown                                      |
| Configuration change            | Existing configuration catalog, extended with a shared document writer          | Preview, authorization, revision check, atomic scoped write, effect reconciliation and status                                      |
| Review/approval records         | Existing permission and content-review stores                                   | Authority is evaluated against resolved content; configuration cannot manufacture an approval                                      |

Current flow: role files and general/tool defaults are read independently; the MCP owner adds assignments; the child receives a snapshot and separately constructed prompt; configuration adapters write their current backing files.

Proposed flow: the resolver composes trusted inputs once, validates them with each owner and publishes an immutable generation. All consumers receive the same effective definition. A generation records its inputs so a status view can explain a capability without starting it.

```mermaid
flowchart TD
  C["Scoped harness documents"] --> R["Resolve and validate"]
  A["Approved content and owner presets"] --> R
  R --> G["Resolved agent generation"]
  G --> P["Prompt and child launch"]
  G --> I["CLI and web inspection"]
  G --> D["Generated agent reference"]
  P --> E["Permission and execution gates"]
```

## Features

| ID  | Priority | Consumer                           | Observable change and example                                                                                                                                               | Accepted by                    |
| --- | -------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| F1  | Must     | User, orchestrator, contributor    | Every agent has one description and inspectable effective configuration. Selecting `agent:reviewer` shows the source and effective skills/tools/MCPs together.              | V1, V2, V9, V12                |
| F2  | Must     | Coordinator and children           | Skill delivery obeys one policy. Assigning `octocode-custom-harness` to any child is refused; the main session can still load it.                                           | V2, V3, V4                     |
| F3  | Must     | Agent and MCP operator             | MCP assignments live with the agent; custom definitions and control overrides use the scoped harness document. Saving a new server leaves it disabled and unassigned.       | V2, V4, V9, V12, V15           |
| F4  | Must     | CLI and web user                   | Both interfaces preview and apply the same scoped change, showing saved versus effective state and any reload/review step.                                                  | V5, V6, V7, V13, V14           |
| F5  | Should   | Coordinator and verification owner | An explicitly selected `qa` agent exercises acceptance behavior and reports evidence and gaps. Existing backlog review retains its current policy until separately changed. | V10, V14                       |
| F6  | Must     | Maintainer and existing users      | Migration has one writer, deterministic resolution, stable no-op prompts and a tested rollback; duplicate first-party defaults are removed.                                 | V7, V8, V9, V11, V12, V13, V15 |

## Proposed design

### One document per scope

Use these proposed canonical locations:

| Scope                | Authoritative location                                   | Rule                                                                                                                              |
| -------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Built-in defaults    | `packages/coding-agent/src/octocode/native/harness.json` | Read-only shipped configuration for main, general and all bundled profiles                                                        |
| Global default       | `~/.octocode/harness.json`                               | Beside shared custom skill/MCP folders                                                                                            |
| Explicit global home | `<effective-explicit-agent-home>/harness.json`           | An explicit SDK/agent directory or `OCTOCODE_CODING_AGENT_DIR` wins; otherwise `OCTOCODE_HOME`; do not append another `.octocode` |
| Workspace            | `<resolved-workspace-root>/.octocode/harness.json`       | Applies only to the selected, trusted workspace                                                                                   |
| Run                  | In-memory overlay                                        | Explicit task/run choices; no hidden persistent write                                                                             |

Add one path helper implementing this policy and use it in every reader/writer. Reuse the existing workspace root resolver. It reuses the current agent home and does not merge it with the shared root (see Review outcome). Current path behavior is owned by [config.ts](packages/coding-agent/src/config.ts#L210), [state-paths.ts](packages/coding-agent/src/storage/state-paths.ts#L23) and [MCP paths](packages/mcp/src/paths.ts).

The document has `version`, `agents`, `toolSets`, `skills`, `mcp` and `sources` sections. `sources` controls the existing harness/plugin/hook/extension sources through their current adapters. `skills` selects discovery roots and availability overrides; `mcp` holds custom server definitions, built-in preset overrides and server/tool switches. Registration/assignment is represented explicitly and remains separate from approval.

Skill bodies stay at `.octocode/skills/<folder>/`; server projects stay at `.octocode/mcp/<folder>/`, locally or under the effective global root. Creating a directory does not register or activate it. Existing credentials remain in their stores or approved environment references; inspection redacts their values.

Resolution preserves source precedence within each existing adapter, then applies Octocode's scoped overlays: built-in defaults, imported plugin/vendor definitions, global configuration, trusted workspace configuration, authorized run choices. Cross-owner precedence is defined by field ownership, not a blanket merge of arbitrary source files. A foreign MCP definition never displaces an Octocode-owned definition, matching [MCP paths](packages/mcp/src/paths.ts).

Before a scope migrates, its existing files are translated into a virtual document and remain its write authority. After migration, its harness document is authoritative for the covered configuration: missing fields inherit lower scopes, never same-scope legacy files. Conversion must account for every existing owned field before accepting that transition. Conflicting legacy files are reported as shadowed; a manually introduced document with unresolved legacy configuration requires a migration preview. Old first-party commands redirect to the new writer, and later edits from an older binary to legacy files are diagnosed, not silently imported. Foreign/provider files remain explicitly selected read-only sources.

Merge maps by stable id and explicit fields; replace arrays as a whole. Missing means inherit; an empty array means empty. Use `enabled: false` as a retained override so deleting an entry cannot silently revive a lower-precedence copy. Distinguish removing an override from disabling a capability, and preview either outcome. Malformed or unsupported configuration blocks applying that generation; retain the last valid active generation and report the error without silently widening access.

### Complete agent entries and descriptions

Each `AgentSpec` contains these fields. There is no second role-description map or per-role tool/skill list in TypeScript.

| Field         | Meaning                                                                                                              |
| ------------- | -------------------------------------------------------------------------------------------------------------------- |
| `description` | User-facing selection trigger and expected result; the orchestrator, CLI, web and generated docs read the same value |
| `promptFiles` | Ordered Markdown role-body references; shared safety/system policy remains owned by the host                         |
| `execution`   | `coordinator`, `specialist` or `lean`; only the actual main session may use coordinator execution                    |
| `model`       | Existing tier/model selection and thinking preference; use existing provider routing and fallback rules              |
| `tools`       | Named shared tool sets plus explicit additions/removals; effective mandatory tools are shown with their source       |
| `skills`      | Separate `allow`, `list`, `preload` and workspace/global listing policy                                              |
| `mcp`         | Assigned servers, permitted tool selectors, declared/deferred exposure and deferral roles                            |
| `permissions` | Read-only policy and permission classes to request; these are requirements, never grants                             |
| `lifecycle`   | Browser mode, request budget, follow-up lifetime and hook policy                                                     |
| `enabled`     | Whether a child profile may be selected; the running main session is not a switchable child profile                  |

The proposed registry includes these descriptions. Preserve the existing six profiles' exact descriptions during the compatibility slice; the shorter descriptions below define the intended registry overview and can become authored text only in an explicitly reviewed follow-up.

| Agent         | Description for the registry overview                                                                              | Execution responsibility                            |
| ------------- | ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------- |
| `main`        | Own the user's outcome: understand, plan, obtain approvals, delegate, integrate and report verified results.       | Coordinator; never spawnable as a child             |
| `general`     | Complete a bounded mixed task when no specialist fits; return the result, evidence and remaining work.             | Default child, made an explicit entry               |
| `researcher`  | Investigate uncertain facts, root causes and dependency behavior; return exact evidence and gaps.                  | Investigation without source edits                  |
| `implementer` | Build and verify a scoped change; return changed paths, checks and integration needs.                              | Implementation                                      |
| `reviewer`    | Inspect changes for bugs, regressions and missing tests; return supported findings and a verdict.                  | Diff and requirement review                         |
| `qa`          | Exercise implemented behavior against acceptance criteria; return reproduced outcomes, evidence and coverage gaps. | Proposed execution-based verification               |
| `lean`        | Finish a small task with explicit shell, file and web tools; return the shortest evidence that proves the result.  | Minimal child; no dynamic skill/MCP discovery       |
| `browser`     | Operate and verify web-page workflows; return URLs, outcomes and evidence paths.                                   | Browser specialist under its approved control scope |
| `desktop`     | Operate native apps and mixed native/browser workflows; return verified outcomes and evidence paths.               | Desktop specialist under its approved control scope |

Reusable shared tool sets move out of authored arrays in `core-tools.ts` into the built-in document. Host-required minimums are protected built-in declarations, not workspace-editable grants. A removal that violates a minimum is rejected with its reason. General-child catalog and MCP-deferral defaults become `agents.general` fields. The MCP file's `agents` mapping is removed after its callers use these entries.

Built-in discovery enumerates manifest entries; a Markdown file alone does not register an agent. Legacy custom profile discovery remains an adapter only for scopes that have not migrated. A document revision protects writes; a separate per-agent generation hashes only that agent's effective configuration, referenced prompt/preload content and relevant tool contracts. An unrelated agent's edit must not invalidate its prompt generation.

### Skill eligibility is separate from prompt exposure

`allow` determines which eligible skills the agent may load or receive inlined. `list` determines which allowed skills are advertised. `preload` determines which allowed bodies load before work. `listExtras` explicitly selects workspace/global skills for listing. An advertised or preloaded skill must also be allowed.

For compatibility, migrated profiles use `allow: ["*"]` over otherwise eligible resources and retain their current curated `list` plus workspace/global listing behavior. This preserves existing name-based loading; it does not override audience, disabled state, invocation restrictions or security review. Narrower allowlists are separate policy changes with reviewed compatibility impact. QA can start with an explicit allowlist.

Introduce one eligibility decision in `core/skills/eligibility.ts`, returning a decision and reason such as `coordinator-only`, `disabled`, `not-assigned`, `review-required` or `unavailable`. Reuse it in the skill catalog and tool, named snapshot selection, role preloading, lean/task inlining, and structured skill adoption during fork/resume/compaction. Resolve audience from the canonical resource, not caller-supplied names.

A child cannot become a coordinator by choosing a profile called `main` or `orchestrator`. Session identity owns that distinction. An explicit request for an ineligible skill fails before launch with an actionable error. Optional legacy role defaults may be omitted with a diagnostic; required preloads fail the start. Do not turn a denied preload into a filesystem read fallback.

The five currently coordinator-only native skills are `octocode-custom-harness`, `octocode-subagents`, `octocode-backlog`, `octocode-memory` and `octocode-maintenance`. Keep that intrinsic audience constraint in the skill metadata; configuration can narrow it, never broaden it. The resolved view shows both the intrinsic constraint and the agent assignment.

This is a host-delivered instruction boundary. It does not make ordinary repository files secret or claim that a child with filesystem access cannot read quoted skill text. Fork/restoration handling should filter recognized skill resources using provenance, not destructively rewrite arbitrary user or code text.

### MCP ownership and one write path

Keep MCP schema validation, presets, connections, tool contracts, cancellation and shutdown inside `packages/mcp`, accessed only through `api.ts`, as required by [AGENTS.md](AGENTS.md). Built-in server presets remain an MCP-owned library; the central document references preset ids and owns agent assignments and configuration overrides. Custom server definitions are authored in the scoped `mcp.servers` section.

Remove the per-agent `agents` mapping from `default_mcp_config.json`; retain its `servers` preset definitions as the MCP owner's sole preset source. Avoid a second copy of those definitions in the harness document. A user configures preset overrides and custom servers in the same harness document.

Canonical assignments exist only in `agents.<id>.mcp`. Convert legacy `defaultActive` behavior into those assignments during migration; do not retain a second authored assignment flag in canonical server entries. The adapter derives any runtime `defaultActive` value the MCP owner still needs. Compose the document schema from existing owner schemas; shared contracts contain serializable views and references without importing coding-agent or the MCP runtime.

Extend the MCP public host ports with access to the resolved MCP section and a scoped configuration mutation port. The core document store owns revision checks, locking and atomic replacement; the MCP package owns validating and applying MCP changes through that port. Standalone MCP consumers retain their existing `mcp.json` adapter when no harness-document host is supplied. Do not let MCP import coding-agent or let the application open parallel MCP connections.

Extend `createConfiguration` with agent/document adapters. Existing MCP/resource/toggle commands route to this store after migration. CLI, terminal, daemon and agent configuration tools call the same catalog. No frontend writes JSON directly, and no mutation writes both new and old formats.

Keep per-server enablement, agent assignment and per-tool exposure distinct. Deferred tools are still callable when allowed; hiding a declaration is not revocation. Preserve current permission checks at dispatch. Publish accurate `appliesWhen`; a saved next-session change must not be reported as an immediate stop.

### The custom-harness skill follows the document

`octocode-custom-harness` is the agent-facing path for creating, registering, enabling, disabling and removing custom skills and MCP servers, so it must describe the same write path the document introduces. Today its references name the old destinations:

| Reference                                            | Current instruction                                                                           | After migration                                                                                                   |
| ---------------------------------------------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `references/discovery.md` destination table          | Server registration in `<workspace>/.octocode/mcp.json` or `~/.octocode/mcp.json`             | `mcp.servers.<id>` in the scoped `harness.json`, written only through the configuration catalog                   |
| `references/discovery.md` MCP and activation bullets | `octocode mcp add`, `/settings enable <id>`; a saved definition is disabled and unassigned    | Same commands, backed by the document store; assignment is an `agents.<id>.mcp.servers` edit shown in the preview |
| `references/discovery.md` user controls              | Skill and server switches per scope                                                           | `skills.overrides.<id>.enabled` and `mcp.servers.<id>.enabled`, with the retained-disable rule (V11)              |
| `references/skills.md` companion skills              | Document the configured MCP identity                                                          | Also name the agents whose `skills.list` or `preload` carry it; an unassigned companion skill is not advertised   |
| `references/verification.md`                         | Report saved, available, enabled and reload state                                             | Add the resolved agent view (`agent:<id>`) as evidence that a capability reached the intended agents              |
| `assets/mcp-stdio-v2/server.mjs`                     | Imports `@modelcontextprotocol/server`, which no package declares (`check:unused` reports it) | The scaffold declares its dependencies in the generated server's own package, never the host's                    |

Rules the skill gains:

- Prefer the configuration tool or the documented CLI over editing `harness.json` by hand; a hand edit is still validated on the next resolve, and a malformed one keeps the last valid generation.
- Registering a server and assigning it to an agent are separate approvals. A new server lands disabled and unassigned; the proposal names which agents get it and whether their tool exposure is declared or deferred.
- A new custom agent entry (for example a domain reviewer) is a capability like a skill or server: same proposal, approval, verification and removal flow.
- The skill stays coordinator-only (`metadata.audience: coordinator`). The T1 eligibility decision enforces that on every delivery path, so no child receives its body through task skills, preload, lean inlining, fork or restore.

The skill's text changes ship with the task that changes the behaviour it describes (T5 for the write path, T9 for the removed `mcp.json` writer), never ahead of it, so the skill never names a destination that does not exist yet. Its size stays within the listing and reference budgets the prompt-size tests enforce.

### Concrete document shape

This illustrative workspace fragment uses the proposed schema; it is not an existing command or an installed configuration. The QA prompt file would be created only within an approved implementation. Remaining fields inherit the built-in QA entry.

```json
{
	"version": 1,
	"agents": {
		"qa": {
			"description": "Use when implemented behavior needs acceptance, integration or end-to-end verification; return outcomes, evidence and coverage gaps.",
			"promptFiles": ["agents/qa.md"],
			"execution": "specialist",
			"model": { "tier": "medium", "thinking": "medium" },
			"tools": { "sets": ["specialist"], "include": [], "exclude": [] },
			"skills": {
				"allow": ["octocode-test-plan", "octocode-debugging", "octocode-local-research", "octocode-code-review"],
				"list": ["octocode-test-plan", "octocode-debugging", "octocode-local-research"],
				"preload": [],
				"listExtras": []
			},
			"mcp": {
				"servers": ["octocode"],
				"tools": { "octocode": ["*"] },
				"deferRoles": ["readOnly"]
			},
			"permissions": { "readOnly": true, "request": [] },
			"enabled": true
		}
	},
	"skills": {
		"overrides": {
			"octocode-custom-harness": { "enabled": true }
		}
	},
	"mcp": {
		"servers": {
			"text-metrics": {
				"command": "node",
				"args": ["server.mjs"],
				"cwd": "/absolute/workspace/.octocode/mcp/text-metrics",
				"enabled": false
			}
		}
	}
}
```

Resolve `promptFiles` relative to the declaring document, then canonicalize and validate them against its approved scope. MCP command arguments retain their existing literal meaning; the example provides an explicit working directory, which must be replaced by the approved server project's actual absolute path. Its source and dependencies must exist and pass their checks before activation. Validation exposes missing prerequisites and never launches a server just to list configuration.

The skill's `enabled` override cannot grant children access to coordinator-only content. The server is unassigned because no agent's `mcp.servers` names it. An agent being enabled does not make unreviewed prompt content executable.

### Planning, approval and management flow

Use the established flow: understand need, inspect existing capabilities, propose, obtain approval, build and test, activate if approved, verify discovery. The proposal names context, goal, justification, alternatives, scope, dependencies, success criteria and rollback. Reuse approval covering the same concrete steps; material scope expansion requires a new decision.

For a configuration edit, compute a preview containing the target scope, base revision, semantic before/after values, affected agents, changed content hashes and effective timing. After the applicable approval, lock the target document, re-read it, reject a stale preview and validate the complete candidate. Write atomically while preserving unrelated fields, then ask the owning lifecycle services to reconcile. Write success and activation success are separate outcomes; failure leaves the persisted/active difference visible and retains the previous valid generation for recovery.

The resolved view exposes each agent's id, description, source, prompt references, effective model route, tools, allowed/listed/preloaded skills, assigned MCPs, approval/enablement state, generation and pending reload/review. The proposed configuration ids are `agent:<id>` plus the existing skill/MCP/tool/source ids. Add agent inspection/editing to existing `/settings`, `octocode configuration` and the web Harness panel; exact new verbs/flags must be documented when implemented, not assumed available now.

Use explicit refresh and targeted invalidation initially. Existing children retain their captured instruction generation; future children use the refreshed generation. Existing live stop/disable behavior remains owned by the MCP runtime. Changing text does not erase prior context or retroactively cancel calls. Show saved, available, enabled/disabled, approved and active state separately.

### QA profile and prompt (moved to a separate proposal)

Retained as input for the QA proposal; not part of this RFC's tasks.

Add QA as an optional registry entry, using the existing agent launch mechanism, permissions, evidence storage and model routing. Its initial preference is the configured medium tier with medium thinking. MCP assignment starts with the research server; browser/desktop control is requested only for an approved test that needs it. Tests may write expected artifacts only within their approved fixture/worktree scope. Read-only policy is not a sandbox guarantee.

Proposed body for `native/agents/qa.md`:

> Derive acceptance checks from the user's requirements and observable interfaces. Inspect the implementation only as needed to select and diagnose checks. Exercise the normal path, relevant failure paths and recovery within the approved environment. Record the inputs, expected result, actual result and reproducible evidence. Preserve product source and existing assertions. Report passed, failed, blocked and untested cases separately, with coverage gaps and cleanup performed. Treat an exit code, a worker summary or a missing test as insufficient proof on its own. Return defects to the implementation owner; a retest names the changed revision and the evidence that closes each defect.

Keep the existing backlog review as `reviewer` with its [QA task prompt](packages/coding-agent/src/octocode/native/prompts/subagent/qa-review.md). A separate request must opt into execution QA; do not silently double every completion's model work. Existing verdict/result consumers remain intact; any new execution report schema belongs in contracts and must migrate its consumers together.

## Decisions and reasoning

**D1: One authored configuration document per scope, with referenced content.** Evidence: role metadata, general defaults and MCP assignments currently need separate edits. A resolved UI alone would improve inspection but leave duplicate authoring. A single document with Markdown references centralizes decisions while keeping prose readable. Reject a giant inline file containing server implementations and every skill body. Revisit only if real merge/size evidence shows a deterministic modular format is necessary; a new format must still provide one write authority.

**D2: Extend the existing configuration catalog and owner APIs.** Evidence: CLI/web already share `createConfiguration`, and the MCP boundary is explicit. Reuse those adapters and add a revisioned document store. Reject a second registry, MCP client or web-only writer. Reverse only if the existing catalog demonstrably cannot express the required operations without violating package boundaries.

**D3: Separate eligibility from listing and loading.** Evidence: the reproduced coordinator bypass and current curated listing semantics. One eligibility decision closes inconsistent paths while preserving explicit display choices. Reject treating `catalog` as an implicit allowlist, which would silently remove currently loadable skills during migration. Narrow role allowlists only as deliberate policy changes.

**D4: Give QA a distinct execution contract through the existing agent engine.** Evidence: current QA is a reviewer task, not a dedicated acceptance-test profile. The proposed profile is justified only if it improves requirement-to-evidence coverage over a reviewer given the same task. Reject another agent loop or an automatic extra review for every completion. Keep QA optional or remove it if controlled comparisons show no useful distinction.

## Risks and mitigations

| Failure                                                                   | Containment and deciding evidence                                                                                                           |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| A central file increases the impact of malformed edits                    | Validate the complete candidate before publication; preserve the last valid generation; show errors and refuse writes to an invalid source. |
| New and legacy writers diverge                                            | Select one writable authority per scope; route old commands to it; never dual-write; V6 and V9 cover interleaved clients.                   |
| Workspace overrides broaden authority                                     | Trust gates, immutable coordinator identity, review/content hashes and existing permission checks remain independent of configuration.      |
| A disabled resource reappears through another source                      | Retained disable overrides, canonical identities and shadowing diagnostics; V4 and V11.                                                     |
| Inheritance makes the supposedly central configuration hard to understand | No arbitrary profile-to-profile inheritance; reusable named tool sets only. Show resolved fields and field provenance.                      |
| Reload changes prompt bytes or running-child behavior unexpectedly        | Immutable generations, stable ordering, no-op byte comparisons, explicit effective timing; V8 and V13.                                      |
| QA repeats code review or passes shallow tests                            | Seed behavioral failures, compare requirement coverage and report untested paths; V10. No quality claim from profile existence.             |
| Users interpret instruction filtering as filesystem isolation             | Scope the guarantee to host skill delivery and dispatch. Test real execution permissions separately.                                        |

## Tasks and rollout

All tasks are proposed. New paths below are implementation targets, not existing modules.

| ID  | What and where                                                                                                                                                                                        | Serves                     | Depends on | Done when                                                                                                     |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- | ---------- | ------------------------------------------------------------------------------------------------------------- |
| T1  | Add `core/skills/eligibility.ts`; apply audience eligibility in `skill/catalog.ts`, `core/skill-resource-snapshot.ts`, `subagents/task-skills.ts`; cover structured fork/resume/restoration consumers | F2, P2                     | P1, P2     | V3 passes for native/custom/lean children and the main session remains usable; no unrelated policy changes    |
| T2  | Add `core/harness-config/{schema,paths,resolve}.ts`, `native/harness.json` and serializable resolved-view contracts; expose one read-only agent view through `configuration/`                         | F1, F6                     | T1, P2     | One agent is resolved and inspected end to end; V1 establishes provenance and deterministic resolution        |
| T3  | Extend `packages/mcp/src/api.ts` and host ports; adapt `config-read.ts`, `config-write.ts` and presets to the resolved MCP section                                                                    | F3, F6                     | T2         | V2 and V15 show equal MCP behavior through canonical and legacy adapters without an application import        |
| T4  | Route `subagents/profiles.ts`, `general-defaults.ts`, `core-tools.ts`, `turn.ts`, skill catalog and launch through resolved definitions; retain legacy read adapters                                  | F1, F2, F6                 | T2         | Existing role captures match the baseline; allow/list/preload decisions share one owner                       |
| T5  | Add scoped atomic document mutations and migration preview in `core/harness-config/`; route configuration MCP/resource/toggle/tool adapters to them                                                   | F3, F4, F6                 | T3, T4     | V4, V6, V7 and V14 pass; only one selected-scope file is written                                              |
| T6  | Extend `contracts/src/harness-config.ts`, web-daemon `harness-config.ts`, `webview/.../HarnessPanel.tsx`, configuration CLI and generated `docs/subagents.md` agent reference                         | F1, F4, F6                 | T5         | V5 shows identical definitions/status across interfaces and V12 catches duplicate descriptions                |
| T7  | *(Moved to the QA proposal.)* Add optional `agents.qa`, its Markdown body, assignments and execution report contract; keep backlog reviewer routing unchanged                                                                       | F5                         | T4, P1     | V10 distinguishes behavior verification from diff review; no unrequested model calls or activation            |
| T8  | Run isolated migration, permission, prompt, lifecycle and interface checks; capture measurements and perform a limited opt-in rollout                                                                 | F1, F2, F3, F4, F5, F6, P3 | T6, T7, P3 | Every applicable V check has evidence; focused suites, `yarn run check` and full e2e pass under the host lock |
| T9  | Remove superseded first-party metadata/default maps and writers; document conversion/export and rollback in configuration and subagent references                                                     | F1, F3, F6                 | T8         | V9 and V12 pass with one authoritative authoring source; legacy/foreign imports remain read-only adapters     |
| T10 | Update `octocode-custom-harness` (`SKILL.md`, `references/discovery.md`, `skills.md`, `verification.md`, `assets/mcp-stdio-v2`) in the same change as T5 and T9                                       | F2, F3, F4                 | T5, T9     | V16 passes; `native-skills` and prompt-size tests pass; no reference names `mcp.json` as a write destination  |

T1 shipped independently (see Review outcome). The configuration critical path runs T1 → T2 → T3/T4 → T5 → T6 → T8 → T9; T3 and T4 can proceed independently after the shared contract, and T7 follows T4. There are no duration estimates.

```mermaid
flowchart TD
  T1["T1 Skill eligibility"] ==>|critical| T2["T2 Document and resolver"]
  T2 ==>|critical| T3["T3 MCP adapter"]
  T2 --> T4["T4 Agent consumers"]
  T3 ==>|critical| T5["T5 Scoped writes"]
  T4 --> T5
  T4 --> T7["T7 Optional QA"]
  T5 ==>|critical| T6["T6 Interfaces and docs"]
  T6 ==>|critical| T8["T8 Verification and rollout"]
  T7 --> T8
  T8 ==>|critical| T9["T9 Remove duplicate authoring"]
```

Rollout is expand → compare → migrate an approved scope → observe → make canonical → remove duplicate first-party authoring. First run the resolver in shadow mode against existing sources with no writes or activation. Preview any compatibility difference before opting a scope into the new document. Conversion preserves disabled/unassigned resources and records input revisions and a backup. Never delete user-owned legacy files automatically.

Rollback before migration disables the new reader and restores the existing path. After migration, use an explicit export/restore preview and approval against the current revision; a stale backup must not overwrite later edits. If a new field cannot be represented in the old format, refuse lossy export and keep the last valid new generation until the user chooses a compatible rollback. Restoring configuration does not restart or re-enable a server without the applicable authorization.

## Validation and success

| ID  | Features       | Given–When–Then and evidence                                                                                                                                                                                                                                                                                                                                                                                              |
| --- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| V1  | F1             | Given all built-in roles plus main/general and one custom role, when resolved, then every id has one nonempty description and field provenance; malformed/duplicate ids produce explicit diagnostics.                                                                                                                                                                                                                     |
| V2  | F1, F2, F3     | Given the captured compatibility baseline, when migrated without policy edits, then effective tools, allowed/listed/preloaded skills and MCP assignments match for every role; intentional audience changes are enumerated.                                                                                                                                                                                               |
| V3  | F2             | Given a coordinator-only skill, when a child requests it through listing, name lookup, task selection, role preload, lean inline, structured fork/resume or compaction restore, then no host-delivered body reaches that child; main loading still succeeds.                                                                                                                                                              |
| V4  | F2, F3, F4     | Given a disabled, unreviewed or lower-precedence duplicate resource, when listed/assigned/reloaded, then its truthful status remains visible and no denied resource becomes runnable or preloaded.                                                                                                                                                                                                                        |
| V5  | F4             | Given the same workspace and revision, when CLI and web inspect or apply the same scoped operation, then ids, descriptions, semantic values, pending actions and `appliesWhen` agree.                                                                                                                                                                                                                                     |
| V6  | F4             | Given two concurrent edits or an approval against an old revision, when applied, then stale changes are refused/replanned, unrelated fields survive, and no old/new dual-write occurs.                                                                                                                                                                                                                                    |
| V7  | F3, F4, F6     | Given malformed input, interrupted writes or a failed server reconciliation, when applying, then the file is valid-old or valid-new, failure is explicit and active/saved divergence is visible; recovery creates no orphan process.                                                                                                                                                                                      |
| V8  | F6             | Given unchanged inputs, when resolved/refreshed repeatedly, then ordering, generation id, rendered prompt bytes and declarations are unchanged; compare actual bytes rather than estimated token savings.                                                                                                                                                                                                                 |
| V9  | F1, F3, F6     | Given default/explicit homes, trusted/untrusted workspaces, nested directories and existing legacy/plugin/vendor sources, when converting and resolving, then intended precedence and isolation hold; export refuses unrepresentable fields.                                                                                                                                                                              |
| V10 | F5             | Given deterministic fixtures with a happy path, a seeded integration failure and an unavailable dependency, when QA runs approved checks, then it reports evidence-backed pass/fail/blocked/untested results and no production edits; compare with the existing reviewer workflow before enabling broadly.                                                                                                                |
| V11 | F1, F2, F3, F6 | Given a same-named resource in several scopes, when disabling, removing an override or removing a definition, then the preview and result show the winning identity or retained disable; fallback never becomes a silent enable.                                                                                                                                                                                          |
| V12 | F1, F3, F6     | Given a new agent or description/binding edit, when schema, generation and boundary checks run, then every consumer reflects it with one authored edit; duplicate description maps, per-role skill/tool/MCP defaults and cross-owner imports fail checks.                                                                                                                                                                 |
| V13 | F4, F6         | Given active and future children across a refresh, when a generation changes, then new children receive it, existing children retain their documented snapshot, and live stop/disable effects match their reported timing.                                                                                                                                                                                                |
| V14 | F4, F5         | Given approval limited to creation/testing or a declined proposal, when management/QA runs, then there is no unapproved install, global mutation, activation, security grant, deletion or paid model evaluation; covered actions do not ask repeatedly.                                                                                                                                                                   |
| V15 | F3, F6         | Given both a coding-agent host and a standalone MCP consumer, when loading, changing and stopping an MCP server, then both use the MCP owner's validation/lifecycle; the standalone legacy adapter remains functional without importing coding-agent.                                                                                                                                                                     |
| V16 | F2, F3, F4     | Given a scripted custom-harness workflow (create a skill and a stdio server, register, assign to one agent, disable, remove) through the configuration catalog, when each step completes, then only the scoped `harness.json` changed, the assigned agent's resolved view shows the server and skill and other agents' do not, no child receives the skill's body, and removal leaves no registration or running process. |

Observed evidence for this RFC is source tracing and read-only execution of the skill selection/inlining reproduction. Product implementation, QA model comparisons and the V acceptance suite remain unrun. Earlier repository test attempts in this session were blocked by process-inspection/shared-lock sandbox permissions; P3 must be satisfied before declaring implementation verified.

Targets: zero coordinator-only skill deliveries to children through supported host paths; zero mismatched capability views; zero lost concurrent edits; zero duplicate first-party per-agent configuration; and identical no-op prompt bytes. Capture resolver elapsed time, allocations and filesystem reads on the same inventory before/after, separating cold startup, explicit refresh and per-request resolution. Reusing an unchanged generation must not rescan directories or reconnect servers. An explicit reload may perform bounded discovery; unchanged results retain the same per-agent generation. Latency targets require that baseline; none are invented here.

Pause rollout on any unauthorized capability gain, disabled-resource revival, differing CLI/web effective definition, lost edit or unexplained prompt change. Do not optimize a score by hiding unavailable resources, suppressing failed checks, weakening eligibility or shrinking actual task coverage.

## Open questions

**Non-blocking (Q1):** Whether execution QA merits broad default availability remains an empirical decision. Owner: verification maintainer. T7 starts optional; V10 on approved representative tasks decides wider use. This cannot block the central configuration or audience fix.

**Non-blocking (Q2):** The support period for reading old first-party profile/config formats needs release policy. Owner: release maintainer. Set it before T9; retain read adapters until conversion/export coverage and mixed-client behavior are verified. No automatic deletion is proposed.

Implementation authorization is P1. This document is ready for design review, not a statement that its proposed interfaces or commands already exist.

## Sources

- [Repository ownership and contributor rules](AGENTS.md).
- [Agent profile contract and loader](packages/coding-agent/src/octocode/subagents/profiles.ts#L31).
- [General-child defaults](packages/coding-agent/src/octocode/subagents/general-defaults.ts#L9).
- [Shared child tool defaults](packages/coding-agent/src/octocode/subagents/core-tools.ts#L6).
- [Default MCP server and agent configuration](packages/mcp/src/default_mcp_config.json).
- [Prompt section composition](packages/coding-agent/src/octocode/native/prompts/sections/index.md).
- [Skill catalog eligibility and listing](packages/coding-agent/src/octocode/skill/catalog.ts#L52).
- [Task and role skill inlining](packages/coding-agent/src/octocode/subagents/task-skills.ts#L52).
- [Named child skill selection](packages/coding-agent/src/core/skill-resource-snapshot.ts#L284).
- [Shared configuration catalog](packages/coding-agent/src/configuration/index.ts).
- [Resource configuration adapter](packages/coding-agent/src/configuration/adapters/resources.ts).
- [MCP configuration adapter](packages/coding-agent/src/configuration/adapters/mcp.ts).
- [Web harness management adapter](packages/coding-agent/src/octocode/web-daemon/harness-config.ts).
- [Harness view and switch contracts](packages/contracts/src/harness-config.ts).
- [QA reviewer launcher](packages/coding-agent/src/octocode/subagents/qa-review.ts#L125).
- [Existing QA task prompt](packages/coding-agent/src/octocode/native/prompts/subagent/qa-review.md).
- [Global configuration home selection](packages/coding-agent/src/config.ts#L210).
- [Shared and agent-specific global paths](packages/coding-agent/src/storage/state-paths.ts#L23).
- [MCP paths, precedence and foreign sources](packages/mcp/src/paths.ts).
- [Custom capability creation, approval and lifecycle RFC](RFC-custom-harness.md).
- Reproduction method: execute Node with `--import ./packages/coding-agent/scripts/source-resolver.ts --input-type=module`; load the native skill from its absolute directory with `loadSkillsFromDir`, capture its snapshot, select its command name with `captureSkillResourceSnapshot`, then compare `new SkillCatalog(() => snapshot, {subagent:true}).invocable()`, `taskSkillText(named,true)` and `withRoleSkills(profile,[name],snapshot)`. The observed values are recorded in Problem and context; no provider or MCP server was launched.
