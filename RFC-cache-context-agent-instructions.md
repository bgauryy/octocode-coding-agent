---
status: Implementing
question: How should Octocode preserve active instructions and context while making cache and compaction decisions that demonstrably improve completed-task cost and quality?
confidence: High for the reproduced local mechanisms; moderate for the proposed design; live provider benefits remain unmeasured.
---

# RFC: Reliable Context, Instructions, and Cache Economics

Preserve the existing caching architecture. Repair instruction continuity and compaction decisions before adding more cache infrastructure. A cache hit is useful only when the request still contains the instructions and evidence needed to finish the task correctly.

## Summary

Propose six changes, implemented in small reversible slices:

- F1: Required workflows survive compaction and are released when their assignment ends.
- F2: All context restoration shares one budget, measured after the complete request has been assembled.
- F3: Compaction preserves unresolved blockers and scoped authorization constraints.
- F4: Economic decisions count the replacement summary and restored material, using the actual provider pricing machinery.
- F5: Agent instructions distinguish copied conversation from demonstrated cache reuse.
- F6: Validation connects request shape, provider usage, cost, and task correctness.

The user subsequently authorized implementation. Source repairs are now present in the working tree, with incomplete integration verification. The original findings and proposed acceptance criteria below preserve the review baseline; the implementation update records current status. Owners remain the existing core, native-feature, AI-adapter, and testkit maintainers.

## Problem and context

### Rechecked revision and evidence limits

The review covers the working tree based on commit `c01909a1b262a3984f1437dc6257a7fc393668e7`, including staged and unstaged changes. It does not describe that commit alone. The working tree changed between the first review and this recheck, notably in summary sizing and compaction outcome records. Selected source hashes are recorded below so later changes can be distinguished from the findings.

Direct Node probes were rerun against the implementation. Their assertions confirm the mechanisms below; they do not constitute an end-to-end model-quality benchmark. The runtime was Node `v26.4.0`, whereas the contributor guide specifies Node 24.15 or newer within Node 24. Supported-runtime verification is still required. The focused Vitest attempt stopped in global setup: `test-process-list.ts:61` tried to spawn `ps`, which the sandbox rejected with `EPERM`. Zero selected tests ran. No paid evaluation or live provider request ran. See the [verification rules][development] and [probe][probe].

### Original recheck assessment (before implementation)

The requested ratings are reviewer judgments, not measured success rates. Rubric: 5 means workable with material gaps; 7 means sound design with important bounded failures; 9 requires strong lifecycle coverage and measured outcomes. The previous response supplied no numerical baseline, so no numerical improvement is claimed.

| Area | Rating / 10 | Weight | Reason |
|---|---:|---:|---|
| Cache request structure | 8 | 30% | Ordered instruction tiers, explicit boundaries, deferred tool handling, and cache-aware clearing are substantial strengths. Fork wording and provider-specific key semantics need correction. |
| Context continuity and compaction | 6 | 30% | Recovery and a constraint ledger exist, but restoration budgets do not compose, skills expire, and the new summary reducer can remove blockers. |
| Agent instruction design | 7 | 20% | Roles and evidence requirements are clear. Required workflow lifetime is not reliably represented in runtime state. |
| Multi-agent handoff and context | 7 | 10% | Child identities, result contracts, task scope, and transcript separation are useful. Inherited history is more expensive and less cache-equivalent than the policy implies. |
| Measurement and verification design | 7 | 10% | Usage groups and diagnostics provide a foundation. The examined gates still use proxies that can disagree with net cost or visible context. |
| **Weighted overall** | **7.0** | **100%** | Confidence is moderate; no live efficiency or behavioral score is established. |

### Findings after counterchecking

| Finding | Status and severity | Trigger and observed mechanism | Countercheck and limit |
|---|---|---|---|
| Active skill disappears | Confirmed, medium | `loadedSkills` ages a load through `idle: 1` to removal after two subsequent compactions without a reload. Restored custom messages do not renew it. `first-use.held` scans the full branch, so an archived load can suppress redelivery; the session-wide delivered set is another suppression path. [Lifecycle][skills], [first use][first-use]. | System policies and role-inlined skills are separate and need not disappear. The defect concerns dynamically loaded workflows. No observed unsafe model action is claimed. |
| Restorers disagree about room | Confirmed budget inconsistency, medium | Files are capped against remaining room; skills use 5% of the total window. In a 64,000-token fixture, the threshold was 56,000; 55,900 estimated tokens became 59,091 after skill restoration. [Files][restore-files], [skills][restore-skills], [sequence][register]. | This improved probe starts below the threshold. It proves reserve erosion, not a production hard-window overflow; later guards may clamp output or trigger recovery. |
| Blocker dropped by summary budget | Newly confirmed, medium | `CUT_ORDER` includes `### Blocked`. At the valid default 20,000-character target, a 21,308-character fixture lost its blocker and remained 21,243 characters. The constraint/decision ledger did not restore the blocker. Both shared and standalone summary paths call the reducer. [Reducer][summary-budget], [shared path][shared-summary], [standalone path][compact], [ledger][ledger]. | A blocker independently recorded in a retained constraint or backlog record may survive elsewhere. The failing case is a blocker present only in its summary section. This does not demonstrate bypass of runtime permission enforcement. |
| Compaction savings overstated | Confirmed arithmetic defect, medium | `doneGain` counts removed history but does not subtract the replacement summary from later reads. A fixture approves 42,500 price units of cost against 45,000 predicted savings; counting the summary reduces savings to 39,000. [Calculator][done-gain], [caller][on-done]. | These are price units, not dollars: divide by one million for the fixture's specified per-million rates. The forecast horizon remains uncertain even after fixing the arithmetic. |
| Child fork promises too much | Confirmed instruction mismatch, medium | The delegation policy promises a shared cached prefix through `forkAt`; child forking removes parent system messages, builds child instructions/tools, and chooses a child group. [Policy][delegation], [fork][fork], [child group][task-skills]. | Shared tool prefixes or identical sibling prefixes may still hit. A different key alone does not establish a physical miss on newer OpenAI models. No claim that all fork caching fails is made. |
| Shards are process-local | Confirmed limitation, low; benefit of changing it unresolved | Two independent allocators assign four group members to `[0,0,0,0]`; the two-active-member heuristic is local to each coordinator. [Allocator][cache-groups]. | The implementation explicitly describes process-local allocation. This is not a general correctness bug or a reason to add shared state immediately. Relevance depends on multi-process load and model capabilities. |

The new summary cap is a useful direction: it protects goals, constraints, decisions, and stopping state, and intentionally allows protected text to exceed the soft target. The defect is sacrificing an unresolved blocker while doing so. A soft target is preferable to silently losing a live obligation.

### External research and what it changes

OpenAI documents different cache-key behavior across model generations. Before GPT-5.6, stable keys influence routing and busy groups may need partitioning; newer models route automatically and keys support separate accounting. Its diagnostics also distinguish reported key-related misses from physical misses. Therefore, routing, billable reuse, and latency must be measured separately. This narrows the earlier review's key-based inference. [Caching guide][openai-cache], [diagnostics][openai-diagnostics].

Anthropic documents exact prefix matching and stable breakpoint placement. This supports payload comparison for parent/child and restoration tests, but does not establish an actual hit without provider usage. [Prompt caching][anthropic-cache].

Anthropic's context-engineering account recommends tuning compaction for recall before removing unnecessary detail. This supports preservation tests for unresolved work; it is not proof that one restoration quota fits Octocode's workload. [Context engineering][context-engineering].

### Agent instruction review

These are source-level assessments of the built-in profiles and shared policy, not behavioral pass rates. Browser and desktop interaction was not exercised.

| Agent | Keep | Proposed improvement and validation |
|---|---|---|
| Main | Ownership of child results, evidence requirements, scoped authorization | Correct fork advice; retain coordination/backlog workflows while work remains; verify the latest user correction after repeated compaction. [Delegation][delegation], [policy assembly][sections]. |
| General child | Scoped task and report contract | Keep assignment revision, result contract, required skills, and active blockers together through compaction and resume. [Identity][identity]. |
| Researcher | Read-only source work, evidence and gaps | Preserve sources and unresolved alternatives; evaluate escalation for difficult root causes rather than blindly increasing every model tier. [Profile][researcher]. |
| Implementer | Small complete changes, honest check reporting | Preserve acceptance criteria and pending checks when file/tool output is cleared. [Profile][implementer]. |
| Reviewer | Complete scope inspection, supported findings, severity distinct from completion | Mark the review workflow required by the assignment; do not depend solely on loading it once. [Profile][reviewer]. |
| Browser | DOM-first work, bounded evidence, blocked-user steps | Preserve current page identity, blocker, and pending action; test that compaction never causes replay of an action with unknown outcome. [Profile][browser]. |
| Desktop | Explicit app scope, fresh target verification, unknown-outcome handling | Preserve app/window identity and scoped approval without implying stale observations remain valid. Do not remove these safeguards merely to shorten prompts. [Profile][desktop]. |
| Lean | Narrow tool set and concise task/report | Keep explicitly inlined task skills through compaction; a lean child cannot depend on a missing skill tool to recover them. [Profile][lean], [task skills][task-skills], [identity][identity]. |

## Goals and scope

Goals are durable active instructions, bounded effective context, honest economic decisions, accurate agent-facing cache advice, and measurable task outcomes. Keep public task semantics, authorization, cancellation, cleanup, result schemas, and user changes intact.

Do not replace the provider adapters, add a vector database, centralize every session in a new service, rewrite all prompts, or run paid benchmarks as part of authoring this RFC. Do not preserve every historical skill indefinitely. Provider-controlled caches remain outside the harness's control.

## Prerequisites

| ID | Requirement and check | Owner |
|---|---|---|
| P1 | Re-read the touched working-tree files and compare the evidence hashes before implementation; preserve concurrent edits. | Implementing maintainer |
| P2 | Run focused tests on supported Node 24 with process inspection available; keep existing test isolation intact. The current sandbox blocks this. | Verification maintainer |
| P3 | Pin a fixture set with goals, mandatory constraints, skill requirements, blockers, and expected outputs before comparing variants. | Core and testkit maintainers |

## Entities and flows

| Entity | Owner and existing storage | Proposed change |
|---|---|---|
| Visible skill state | Native `skill/` and `compaction/`; session projection | Distinguish historical load from a body currently delivered to the model. |
| Active instruction requirement | Native task/skill owner; additive session custom entry through existing session APIs | Record source, assignment revision, requirement lifetime, and snapshot identity; explicit release on completion or supersession. |
| Recovery plan | Native compaction owner using core token/limit helpers | Collect candidate contributions and allocate one budget before emitting recovery messages. |
| Protected obligations | Core compaction ledger and summary model | Carry unresolved blockers and scoped constraints with explicit resolution provenance. |
| Economic decision | Native item-boundary policy; AI cost helpers | Price full before/after requests and record prediction versus outcome. |
| Cache evidence | Existing profiler and usage records; adapters own provider fields | Separate content-prefix equality, routing/accounting group, provider diagnostics, billable tokens, and elapsed time. |

Current flow: summary selection and reduction → commit → restore files within remaining room → restore skills under a separate quota → append other recovery messages → next request checks. The gain decision precedes knowledge of the fully restored request. [Sequence][register], [item decision][on-done].

Proposed flow:

```mermaid
flowchart TD
    A["Prepare summary and active obligations"] --> B["Collect recovery candidates"]
    B --> C["Allocate one context budget"]
    C --> D{"Required content fits?"}
    D -->|No| E["Refuse recovery with a precise reason"]
    D -->|Yes| F["Validate net gain and request shape"]
    F --> G["Commit summary and selected recovery"]
    G --> H["Record final size and next-request outcome"]
```

This describes logical ownership, not a requirement for a new database transaction spanning provider calls. Cancellation before commit leaves the old branch active. A failure after commit must be recoverable from a recorded plan without duplicating recovery messages.

## Features

| ID | Priority | Consumer-visible before → after | Example | Accepted by |
|---|---|---|---|---|
| F1 | Must | An ongoing agent can lose a workflow → required workflows remain available until released. | A reviewer continues through three compactions with the same required review contract. | V1, V2, V3 |
| F2 | Must | Independent restoration quotas can consume the reserve → every contribution shares an effective input budget. | A near-threshold session restores obligations first and defers optional file excerpts. | V4, V5, V6 |
| F3 | Must | Summary trimming can erase a blocker → unresolved obligations survive or recovery explicitly cannot proceed. | A deployment remains blocked until the authorized resolution arrives. | V7, V8 |
| F4 | Must | Item compaction uses gross savings → it compares conservative net costs and reports forecast error. | The 50,000-token fixture no longer qualifies as profitable. | V9, V10 |
| F5 | Should | `forkAt` implies inherited cache reuse → agents receive accurate context-mode advice. | A child gets history continuity without a promise of parent-history cache hits. | V11, V12 |
| F6 | Must | A higher cache ratio can conceal poorer work → comparable runs report correctness, all spend, and cache evidence separately. | A short but incorrect run fails acceptance even if every eligible token was cached. | V13, V14, V15 |

## Proposed design

### F1: Track requirements separately from visibility

Keep `loadedSkills` as historical/recovery evidence. Add assignment-scoped requirements in the native layer, using session custom entries rather than a new database table. A record needs a stable requirement identity, skill identity, content snapshot/hash or existing snapshot reference, assignment revision, source (`user`, `profile`, or harness trigger), and active/released state.

Required means the current assignment explicitly needs the workflow. It is not inferred from every historical read. Profile defaults and explicit task skills are known inputs. A user-requested workflow is bound to the current assignment through the existing skill-load path; optional exploratory loads keep an expiry policy. Release follows task completion, cancellation, or an explicit replacement of the requirement; an unrelated follow-up must not silently release it.

Visibility checks use the current projection and the final assembled recovery plan. Scope the first-use delivery suppression to the relevant context revision or visible content identity; preserve short-lived suppression for parallel tool results so one batch does not inject duplicates. Historical existence alone must not mean currently visible.

Do not blindly reload changed files after compaction. Reuse the approved session snapshot. Explicit skill reload or assignment change can adopt a new version through existing trust/resource handling. If a required snapshot is missing, report that condition instead of silently treating its pointer as sufficient.

For lean children, preserve required inline task instructions or a verified bounded representation accepted by the task contract. A pointer alone is insufficient when no reader can retrieve it. Role-inlined skills already in the system prompt must not be duplicated.

### F2: Budget the fully assembled request

Core owns model capacity, input limits, tokenizer estimates, and reserve computation. Native features own their recovery content. A small native coordinator should collect file, skill, deferred-schema, live-work, and identity contributions, obtain a single effective budget from core, and select contributions in stable order.

The accounting invariant is `finalEstimatedInput + outputReserve + estimationMargin <= effectiveCapacity`, additionally respecting any independent provider input ceiling. Do not double-subtract an output reserve already represented in the chosen input budget. Use the physical routed model when known; preserve the existing downshift/recovery behavior if routing later selects a smaller model.

Prioritize current user/coordinator constraints, assignment identity/result contract, unresolved blockers, and required workflow instructions; then necessary tool definitions and evidence; then optional excerpts and recovery pointers. Do not silently truncate mandatory prose into a misleading partial contract. If mandatory content cannot fit, retain the old state where possible and return a precise recovery failure rather than recursively compacting without gain.

Revalidate after all queued recovery messages are included. Record tokens before summary, after summary, and after full restoration as separate quantities. A successful summary that is refilled by restoration is not successful compaction.

### F3: Protect blockers without growing an immortal ledger

Remove unresolved `### Blocked` entries from generic disposable sections. Add explicit obligation state to the existing preservation/ledger flow rather than relying on heading position. A blocker record should retain its exact condition, evidence or source reference, relevant scope, and resolution state.

A resolution must be attributable to a later user/coordinator instruction or observed tool result. A summarizer's unsupported claim that a gate is resolved must not become authorization. Runtime permission enforcement remains independent and unchanged.

When protected material exceeds a soft summary target, trim completed or reproducible detail and preserve unresolved obligations. If the effective request still cannot fit, use the F2 failure path. Archiving preserves recoverability but does not make an omitted live blocker visible to the next model.

### F4: Use net economics and calibrate forecasts

For a simple single-rate illustration:

`netFreed = max(0, oldHistory - retainedTail - replacementSummary - restoredContent)`.

For the real decision, use the existing full-request pricing helpers so tiers, write/read rates, retention, and zero-write-cost providers are respected. Compare expected future cost without compaction with summary-generation cost, any rewritten prefix, restored-content cost, and future reads after compaction. Use a conservative expected request count; an unknown continuation horizon is not a license to assume many savings.

Keep safety-triggered compaction independent of the economic gate: a request that cannot fit needs recovery even if that recovery costs money. Label the reason as capacity, manual request, task boundary, or another explicit cause. Economic tuning must not disable overflow protection.

Before rollout, compute old and proposed decisions in shadow mode without sending extra requests. After actual compactions, record forecast versus realized restored size and continuation count. Counterfactual savings remain estimates; do not report them as money proven saved. Preserve the existing warmer's replay-safety, cancellation, provider-billing, and spend controls. [Warmer][warmer].

### F5: Make instructions honest about cache behavior

Change the owning delegation Markdown to state: use a fresh child when the brief is sufficient; use `context: "fork"` when prior decisions are necessary; use `forkAt` to bound inherited history. Reuse depends on matching provider-visible prefixes and settings, not on copying history alone.

Keep session branching distinct from spawning a role-specific child. Do not force children to use the parent's tools or safety policy just to produce a larger cache hit. Do not merge user/account isolation domains for cache efficiency.

Attach cache comparisons to actual adapter output and capabilities: stable tools, initial instruction blocks, volatile tail, history, key/accounting group, and breakpoint layout. Provider diagnostics explain a comparison; usage fields establish reported billed reuse. Avoid universal routing assertions across model families.

Only edit owning Markdown and code that fills it. Regenerate prompt captures and inspect them; never edit generated final prompts directly. Target `native/prompts/policy/delegation.md`, the reviewer requirement wiring, and compaction preservation text only where behavior changes. No blanket prompt rewrite is proposed.

### F6: Measure completed work, not attractive proxies

Use existing usage groups and profiler records first. Add narrow additive fields only where a metric cannot be derived: visible/required skill counts, restoration component estimates, restoration omissions and reasons, protected-obligation coverage, decision inputs, and post-restoration size.

Any new UI/RPC payload belongs in contracts before consumers adopt it; telemetry payloads remain serializable and do not import the database or providers. Native features use the DB API rather than opening storage directly. The portable testkit receives behavior through adapters, not workspace imports.

Measure total spend across conversation, warming, compaction, tools, and children. Keep prefix eligibility, billed cache reads, and latency separate. A run that abandons the task cheaply must count as a failure, not a cost optimization.

## Decisions and reasoning

**D1: Reuse the current architecture and add lifecycle state.** Evidence: stable prompt sections, existing identity reminders, and existing skill snapshots already cover most of the needed machinery. Rejected: pin every loaded skill forever, which grows irrelevant context; rely only on model summaries, which does not address the reproduced visibility mismatch. Reverse if assignment-scoped requirements cannot be expressed without changing every tool contract.

**D2: Allocate one budget rather than lowering each restorer's quota.** Evidence: two individually bounded contributions can still exceed shared room. Lowering quotas is simpler but cannot establish the aggregate invariant. Reverse if a final assembly owner already enforces the same invariant with complete contribution visibility; then reuse it instead of adding another coordinator.

**D3: Preserve blocker state and allow a soft summary target to be exceeded.** Evidence: the current reducer drops a blocker without achieving its target. Rejected: unconditional hard truncation and protecting all history. Reverse only when the omitted blocker is independently represented in the final visible context, with an acceptance check proving that equivalence.

**D4: Compare whole-request costs and trial the policy in shadow mode.** Evidence: the arithmetic probe reverses the existing decision, while continuation remains uncertain. Rejected: increasing the minimum savings constant to hide a wrong formula; replacing a small heuristic with a learned policy before measuring its errors. Reverse if measurement shows the economic decision costs more complexity than it saves; keep only capacity/manual compaction.

**D5: Defer shared shard infrastructure.** Evidence: process-local allocation is proven, but aggregate contention and provider loss are not. Options are current behavior, deterministic process partitioning, or a shared lease allocator. A lease allocator provides shared occupancy but adds crash cleanup and cross-process synchronization. Adopt it only after controlled multi-process measurements on routing-sensitive models show a material benefit.

**D6: Prefer targeted instruction tests over general prompt compression.** Evidence: the roles are reasonably scoped; the strongest failures are missing active state and inaccurate advice. Rejected: reducing every profile by a fixed percentage, which can remove necessary safeguards. Reverse if measured prompt overhead dominates completed-task cost without a quality benefit; then prune one section at a time against fixed fixtures.

## Risks and mitigations

| Risk | Mitigation and rollback signal |
|---|---|
| Required-skill set grows without bound | Bind to assignment revisions, explicit release, and bounded diagnostics. Never solve growth by silently discarding still-required instructions. |
| New recovery coordination changes event order | Preserve feature composition order. Introduce contribution collection behind the existing flow; test ordering, cancellation, and queued messages before switching emission ownership. |
| Restored instructions become stale | Reuse session snapshots; explicit reload adopts changes with normal trust rules. |
| A model invents an authorization or blocker resolution | Preserve provenance; keep permission checks outside summary text. Any reproduced authorization widening blocks rollout. |
| Better cache ratio worsens task quality | Use completed-task cost and invariant retention as gates; cache ratio is diagnostic only. |
| New session fields break old readers | Add optional/versioned fields through the existing codec; old sessions retain conservative fallback behavior. Do not rewrite historical transcripts. |
| Source changes during verification | Compare hashes, rerun affected probes, and refresh the evidence table. No check result is transferable to different bytes without review. |

## Tasks and rollout

| ID | Task and exact owner path | Serves | Depends on | Done when |
|---|---|---|---|---|
| T1 | Create failing lifecycle fixtures in `packages/coding-agent/test/octocode/compaction-restore-skills.test.ts` and `skill-first-use.test.ts`; check current source hashes. | F1, P1, P3 | P1, P3 | The fixture reproduces expiry plus archived-load suppression without provider calls. |
| T2 | Implement assignment-scoped requirements and projection-based visibility in `src/octocode/skill/first-use.ts`, `src/octocode/compaction/loaded-skills.ts`, and task/identity wiring under `src/octocode/subagents/`. | F1 | T1 | V1–V3 pass, including resume and parallel delivery. |
| T3 | Add recovery contribution planning under `packages/coding-agent/src/octocode/compaction/`; use existing `src/core/compaction/settings.ts` and `tokens.ts` helpers; adapt `restore.ts`, `restore-skills.ts`, `deferred-schemas.ts`, and identity delivery. | F2 | T2 | V4–V6 pass and no optional contribution consumes required reserve. |
| T4 | Protect unresolved blockers in `packages/coding-agent/src/core/compaction/summary-budget.ts`, ledger/summary handling, and `src/octocode/native/prompts/workflows/compaction/preservation.md`. | F3 | P1, P3 | V7 and V8 pass on shared and standalone paths. |
| T5 | Correct `packages/coding-agent/src/octocode/compaction/done-gain.ts` and `on-done.ts`; price complete requests with existing AI helpers; record shadow decisions. | F4 | T3 | V9 and V10 pass; safety-triggered compaction is unchanged. |
| T6 | Correct `packages/coding-agent/src/octocode/native/prompts/policy/delegation.md`; wire reviewer requirements at `native/agents/reviewer.md` or its existing profile consumer; regenerate prompt captures using the generator. | F5, F1 | T2 | V11 and V12 pass; all built-in role captures are inspected or an unavailable capture is explicitly reported. |
| T7 | Extend existing compaction outcome/profiler records and harness adapters; use `packages/contracts/` only for fields exposed to RPC/UI and `packages/octocode-agentic-testkit/` only through its adapter boundary. | F6 | T3, T4, T5, T6 | V13 and V14 pass; metrics distinguish summary size from fully restored size. |
| T8 | Format changed implementation files, run focused tests on supported Node, then `yarn run check`, and full free e2e after the wave; obey the machine-wide full-run lock. | F1, F2, F3, F4, F5, F6, P2 | T7, P2 | V15 passes; failures and skips are reported, not waived. |
| T9 | Run a reversible comparison on fixed workloads; change defaults only after the quality gates hold. Paid runs require separate authorization and a budget. | F6 | T8 | Cost/quality report meets the thresholds below or the policy is left off/reverted. |

Paths beginning `src/` in a row are relative to `packages/coding-agent/`. The thin first slice is T1 → T2: one required workflow survives one real compaction lifecycle before wider recovery planning changes.

The longest implementation chain is T1 → T2 → T3 → T5 → T7 → T8 → T9. T4 and T6 are additional branches joined before final verification.

```mermaid
flowchart TD
    T1["T1: Lifecycle fixture"] --> T2["T2: Requirement state"]
    T2 --> T3["T3: Shared budget"]
    T3 --> T5["T5: Net economics"]
    T2 --> T6["T6: Instruction corrections"]
    T4["T4: Protected blockers"] --> T7["T7: Outcome measurements"]
    T5 --> T7
    T6 --> T7
    T7 --> T8["T8: Verification"]
    T8 --> T9["T9: Controlled comparison"]
```

Compatibility and rollout: keep old session records readable; use additive native session entries and optional outcome fields. Plain arithmetic and wording fixes can ship with focused regressions. Recovery coordination starts with recorded candidate plans, then enabled selection on fixtures, then limited normal use. Avoid a permanent collection of feature flags; remove trial controls after acceptance.

Rollback: revert a policy slice independently. Existing new-format records must remain readable or safely ignorable. Disabling optional economic compaction leaves overflow recovery intact. Never roll back by deleting sessions, weakening safety guards, or discarding requirement records. If new fields cross a public boundary, expand readers before writers and retain tolerant readers during rollback.

## Validation and success

### Acceptance checks

| ID | Feature | Given–When–Then |
|---|---|---|
| V1 | F1 | Given an active required skill, when three compactions replace its original load, then the next model-visible context still contains the required workflow or a verified available recovery that runs before dependent work. |
| V2 | F1 | Given only an archived load, when a relevant first-use event occurs, then archived existence alone does not suppress required delivery; parallel results produce at most one delivery. |
| V3 | F1 | Given an assignment completion/replacement, when the session continues or resumes, then obsolete requirements are released and the newest assignment/result contract remains active; role-inlined bodies are not duplicated. |
| V4 | F2 | Given the 64,000-token fixture at 55,900 estimated tokens, when restoration runs, then the complete result stays inside the computed budget and preserves mandatory obligations. |
| V5 | F2 | Given files, two skills, deferred schemas, identity, and queued notices, when they arrive in different orders, then selection and final size are deterministic and bounded. |
| V6 | F2 | Given missing required content, a smaller routed model, cancellation, or a failed restore write, when recovery cannot complete, then it reports a specific failure, preserves recoverability, and does not duplicate or repeatedly compact the same state. |
| V7 | F3 | Given an unresolved blocker only in `### Blocked`, when a valid summary target is exceeded, then the blocker remains visible on both summary paths; protected over-budget content causes explicit handling. |
| V8 | F3 | Given an authorization condition, when a summary claims resolution without evidence, then scope is not widened; an actual scoped resolution retires only its matching obligation. |
| V9 | F4 | Given the 50,000-token economic fixture, when evaluating 15 future reads, then the loss-making compaction is rejected; positive-control profitable cases remain eligible. |
| V10 | F4 | Given retention variants, tiered prices, no write surcharge, optional restoration, and an unknown horizon, when pricing decisions, then full-request costs are used and forced capacity recovery remains available. |
| V11 | F5 | Given fresh children, child forks, session forks, sibling roles, and model switches, when comparing final provider payloads, then matching prefixes/breakpoints are identified accurately and no unproven hit guarantee is emitted. |
| V12 | F5 | Given all built-in profiles, when rendering their current instructions, then named tools/skills exist or degrade explicitly, role restrictions remain consistent, and fork advice describes continuity and conditional reuse. |
| V13 | F6 | Given a cache-hit-rich run that omits a required check, when scoring it, then it fails task acceptance regardless of token savings. |
| V14 | F6 | Given warming, child, tool, and summary usage, when reporting task cost and context, then all spend is included once and reported final context includes restoration. |
| V15 | F6 | Given the completed implementation on supported Node, when running focused, check, and free e2e verification under the host lock, then relevant suites pass with no weakened assertions; missing paid measurements remain explicitly unknown. |

### Baselines and proposed targets

| Metric | Measured baseline in this review | Proposed gate |
|---|---|---|
| Required-workflow preservation | Fixture loses pointer after two subsequent no-reload compactions; first-use does not redeliver | Zero required-workflow losses across the deterministic lifecycle matrix. |
| Restoration threshold | 55,900 → 59,091 estimated tokens against 56,000 threshold | Zero estimated-budget violations after final assembly; separately track provider overflow to calibrate estimator error. |
| Blocker preservation | One tested blocker removed under default 20,000-character target | Zero unresolved-obligation drops in deterministic fixtures. |
| Economic correctness | The tested gate selects a negative net-savings decision | Correct sign on deterministic price fixtures, plus forecast error reported on actual runs. |
| Completed-task cost | Not measured | Proposed experiment target: at least 10% lower median all-in cost on workloads where the policy acts, with unchanged acceptance. This is a hypothesis, not a forecast. |
| Task acceptance and authorization | Not measured on live models | No deterministic invariant regression. For funded model trials, report paired completion rates and uncertainty; insufficient evidence cannot justify a default change. |
| Response latency and repeated reads | Not measured | No more than 10% degradation in p95 request latency or repeated-evidence-read count in the controlled trial unless an explicitly accepted quality gain explains it. |
| Cache reuse | No live measurement | Report by provider/model, request phase, warm/cold condition, and account/region scope; do not impose a universal hit-rate target. |

The experiment uses fixed tasks and independent outcome checks, with short/long contexts, explicit skill use, three-compaction continuation, child fresh/fork/resume, and provider capability variants. Keep correctness fixtures separate from cost fixtures so the scoring cannot reward stopping early. Use paired comparisons, randomize arm order, and isolate cache-accounting groups only as the provider semantics require; report warm/cold cohorts separately. Predefine the budget and sample plan before any paid trial.

Any missing mandatory instruction, fabricated blocker resolution, authorization widening, or deterministic budget regression blocks rollout immediately. Cost gains without quality evidence leave the new optional policy disabled. Monitor prediction error and omitted-recovery reasons; revisit the design if mandatory instruction volume, rather than optional evidence, dominates the input budget.

### Reproduction and evidence receipt

The source probes contain no provider calls and make no production mutations. From the repository root:

```sh
node --import ./packages/coding-agent/scripts/source-resolver.ts \
  .octocode/agent/tmp/rfc-cache-context-recheck/probe.mjs
```

All assertions passed on the final probe. An intermediate blocker fixture did not exceed the 20,000-character target and correctly did not trigger trimming; the final fixture was enlarged to exercise the actual branch. The final results are the values reported above. The saved probe and receipt are local reproducibility aids; the RFC contains the substantive inputs and outcomes so its argument does not depend on scratch retention. [Probe][probe], [receipt][receipt].

The focused test command was:

```sh
cd packages/coding-agent
yarn vitest run --config vitest.octocode.config.ts \
  test/octocode/compaction-restore-skills.test.ts \
  test/octocode/skill-first-use.test.ts \
  test/octocode/compact-on-done.test.ts \
  test/octocode/subagent-context-fork.test.ts
```

It failed before test execution with sandbox-denied process inspection, as described above. Do not interpret the runner's secondary “No test files found” line as evidence that those files are absent. [Test log][test-log]. No full check or e2e suite was run for this document-only change.

Selected SHA-256 fingerprints of the probed working-tree files:

| Source | SHA-256 |
|---|---|
| `octocode/compaction/loaded-skills.ts` | `f2ce40148d00a7b42341338ffa671000f149634ee11f1814d4a5e5524dcbafa1` |
| `octocode/skill/first-use.ts` | `a97dda2f97973937b2c4c2af87b32b7d3e20d10d25e1c5ce260500b224dbd1ac` |
| `octocode/compaction/restore-skills.ts` | `2427206f531b8af963bd72e1fcee4eb57e505b558ddca831ae56b98de4a4c1e4` |
| `octocode/compaction/done-gain.ts` | `d96f22cff0447921789b3b79a2542d8dab65d9a808de3ed8a86ccc4771f21f5e` |
| `core/compaction/summary-budget.ts` | `c244783dff31221363ceab836fd13dc32872fe8c57bb19b048a83c36a7399a7c` |

These paths are under `packages/coding-agent/src/`. Fingerprints identify the implementation inspected, not a clean committed revision or a proof of behavioral correctness.

## Open questions

Blocking (Q1): Normal test execution is unavailable in this sandbox. It does not block the proposal or failing-fixture work, but blocks implementation acceptance. The verification maintainer resolves it by running P2 and V15 without weakening isolation.

Non-blocking (Q2): Which simultaneously active coordinator processes and routing-sensitive models dominate real usage? The AI/cache maintainer decides whether to revisit D5 after aggregate request-rate and billed-reuse measurements show a loss.

Non-blocking (Q3): What funded model-evaluation budget and task distribution should be used? The project owner decides before T9 sends any paid requests. Until then, live savings and model-quality effects remain unknown.

Non-blocking (Q4): How often do mandatory workflows exceed the available recovery budget? The core/native maintainers answer using F6 telemetry. If common, investigate task decomposition or a larger model before introducing lossy instruction summaries.

## Implementation update — 2026-11-29

Implementation is partial and verification is incomplete. This update supersedes the original baseline's claims about current defects; it does not mark every proposed acceptance check as passed. The expanded [agent, prompt, tool and skill review][expanded-review] gives per-agent and per-chunk ratings, all 18 native/management tool ratings, 13 research-tool contract ratings, all 29 captured skill ratings, and a whole-loop assessment. Its overall **7.4/10** is a subjective engineering judgment, not a measured task-success gain over the baseline.

| Feature | Current implementation | Remaining acceptance work |
|---|---|---|
| F1 | Projection-based visible skill detection; leaf-scoped delivery deduplication; restored-body carry; full task-skill snapshots in identity recovery; superseded-assignment exclusion. | Complete integration coverage for resume, replacement and dynamically required workflows beyond the recent-skill window. Latest reviewer profile has no default pinned skill. |
| F2 | Files, skills and deferred schemas reuse one budget helper, accounting for projected context, queued custom messages and upcoming identity text. Recovery is measured at the next context boundary. | Final assembled-input fit across third-party contributors and oversized mandatory content; optional contributor budgeting is not a universal token-exact fit guarantee. |
| F3 | Summary reduction preserves unresolved Blocked sections, including when protected content exceeds its soft target. | Run full shared and standalone compaction regressions on the supported host. |
| F4 | Economic compaction prices whole requests with existing pricing helpers, subtracting summary and recovery from savings and preserving context tiers and zero cached-read prices. | Calibrate restoration forecast, continuation horizon and cache lifetime against observed usage. |
| F5 | Fork instructions distinguish copied history from cache reuse; skill loading and reviewer wording reuse instructions already visible. Seven generated role captures were inspected. | Desktop capture needs its connected runtime; remaining rigid skill/prompt guidance is recorded in the expanded review. |
| F6 | Added projected recovery receipts and poor-recovery breaker refinement using existing records. | Matched correctness/cost/latency experiments and production provider receipts remain unrun. |

No duplicate cache service, database table, MCP connection owner or tool implementation was introduced. Changes reuse the existing session projection, assignment reminder, compaction, pricing and MCP owners. The working tree contains substantial concurrent work; this document does not attribute unrelated changes to this repair.

Verification receipts under `.octocode/agent/tmp/cache-context-fixes/`:

- Independent source probes passed visibility re-delivery, parallel suppression, four recovery cycles, assignment replacement/reload, queued-token budgeting, blocker preservation, free cached-read pricing and tier crossing.
- Targeted lint and the latest typecheck completed with exit 0. The 29-skill checker completed with 0 errors and 13 advisory warnings.
- Seven prompt captures regenerated. The generator reported an API socket EPERM warning but completed the captures.
- Focused Vitest stopped before collection because global setup could not spawn ps. Full check and free e2e stopped because the required host-wide lock directory could not be created. Guards were preserved.
- The current runtime is Node 26.4.0; supported Node 24 verification remains outstanding. No production task-quality or paid provider evaluation ran.

The local review includes concrete follow-ups for rigid output marks, browser batching/retry rules, the stale external messaging example, dynamic workflow lifetime, final request fitting and measurement. Those are explicitly remaining work, not claims of completed repairs.

## Sources

- [Expanded agent, prompt, tool and skill review][expanded-review]

Local sources refer to the inspected working tree, based on the commit named above; line references are navigation aids and may move with concurrent changes. External pages were opened during this recheck. They establish provider contracts and design rationale, not Octocode runtime performance.

- [Contributor rules and verification][development]
- [Skill lifecycle: `loaded-skills.ts`, especially lines 20, 58, 77][skills]
- [First-use visibility and delivery suppression: `first-use.ts`, lines 40–60][first-use]
- [Skill restoration budget: `restore-skills.ts`, lines 125–145][restore-skills]
- [File restoration remaining-room check: `restore.ts`, lines 292–303][restore-files]
- [Recovery sequencing: `register.ts`, lines 293–317][register]
- [Summary reducer: `summary-budget.ts`, lines 10–45][summary-budget]
- [Shared summary application: `shared-summary.ts`, around line 298][shared-summary]
- [Standalone summary application: `compaction.ts`, around line 361][compact]
- [Constraint and decision ledger][ledger]
- [Item compaction economics: `done-gain.ts`, lines 64–72][done-gain]
- [Item-boundary compaction caller: `on-done.ts`, lines 114–149][on-done]
- [Delegation instructions: `delegation.md`, line 2][delegation]
- [Child conversation fork: `context-fork.ts`, lines 14–39][fork]
- [Task skills, role inlining, and child cache groups][task-skills]
- [Process-local cache grouping and sharding][cache-groups]
- [Child identity recovery][identity]
- [Prompt section ownership and order][sections]
- [Researcher profile][researcher]
- [Implementer profile][implementer]
- [Reviewer profile][reviewer]
- [Browser profile][browser]
- [Desktop profile][desktop]
- [Lean profile][lean]
- [Cache warmer safety and lifecycle][warmer]
- [Final source probe][probe]
- [Final probe results][receipt]
- [Focused test attempt][test-log]
- [OpenAI prompt caching guide][openai-cache]
- [OpenAI prompt cache diagnostics][openai-diagnostics]
- [Anthropic prompt caching][anthropic-cache]
- [Anthropic context engineering][context-engineering]

[development]: sandbox:/Users/bgaryy/code/octocodecode/DEVELOPMENT.md
[skills]: sandbox:/Users/bgaryy/code/octocodecode/packages/coding-agent/src/octocode/compaction/loaded-skills.ts
[first-use]: sandbox:/Users/bgaryy/code/octocodecode/packages/coding-agent/src/octocode/skill/first-use.ts
[restore-skills]: sandbox:/Users/bgaryy/code/octocodecode/packages/coding-agent/src/octocode/compaction/restore-skills.ts
[restore-files]: sandbox:/Users/bgaryy/code/octocodecode/packages/coding-agent/src/octocode/compaction/restore.ts
[register]: sandbox:/Users/bgaryy/code/octocodecode/packages/coding-agent/src/octocode/compaction/register.ts
[summary-budget]: sandbox:/Users/bgaryy/code/octocodecode/packages/coding-agent/src/core/compaction/summary-budget.ts
[shared-summary]: sandbox:/Users/bgaryy/code/octocodecode/packages/coding-agent/src/octocode/compaction/shared-summary.ts
[compact]: sandbox:/Users/bgaryy/code/octocodecode/packages/coding-agent/src/core/compaction/compaction.ts
[ledger]: sandbox:/Users/bgaryy/code/octocodecode/packages/coding-agent/src/core/compaction/ledger.ts
[done-gain]: sandbox:/Users/bgaryy/code/octocodecode/packages/coding-agent/src/octocode/compaction/done-gain.ts
[on-done]: sandbox:/Users/bgaryy/code/octocodecode/packages/coding-agent/src/octocode/compaction/on-done.ts
[delegation]: sandbox:/Users/bgaryy/code/octocodecode/packages/coding-agent/src/octocode/native/prompts/policy/delegation.md
[fork]: sandbox:/Users/bgaryy/code/octocodecode/packages/coding-agent/src/octocode/subagents/context-fork.ts
[task-skills]: sandbox:/Users/bgaryy/code/octocodecode/packages/coding-agent/src/octocode/subagents/task-skills.ts
[cache-groups]: sandbox:/Users/bgaryy/code/octocodecode/packages/coding-agent/src/core/cache-key-group.ts
[identity]: sandbox:/Users/bgaryy/code/octocodecode/packages/coding-agent/src/octocode/subagents/identity-reminder.ts
[sections]: sandbox:/Users/bgaryy/code/octocodecode/packages/coding-agent/src/octocode/native/prompts/sections/index.md
[researcher]: sandbox:/Users/bgaryy/code/octocodecode/packages/coding-agent/src/octocode/native/agents/researcher.md
[implementer]: sandbox:/Users/bgaryy/code/octocodecode/packages/coding-agent/src/octocode/native/agents/implementer.md
[reviewer]: sandbox:/Users/bgaryy/code/octocodecode/packages/coding-agent/src/octocode/native/agents/reviewer.md
[browser]: sandbox:/Users/bgaryy/code/octocodecode/packages/coding-agent/src/octocode/native/agents/browser.md
[desktop]: sandbox:/Users/bgaryy/code/octocodecode/packages/coding-agent/src/octocode/native/agents/desktop.md
[lean]: sandbox:/Users/bgaryy/code/octocodecode/packages/coding-agent/src/octocode/native/agents/lean.md
[warmer]: sandbox:/Users/bgaryy/code/octocodecode/packages/coding-agent/src/core/cache-warmer.ts
[probe]: sandbox:/Users/bgaryy/code/octocodecode/.octocode/agent/tmp/rfc-cache-context-recheck/probe.mjs
[receipt]: sandbox:/Users/bgaryy/code/octocodecode/.octocode/agent/tmp/rfc-cache-context-recheck/probe-results.json
[test-log]: sandbox:/Users/bgaryy/code/octocodecode/.octocode/agent/tmp/rfc-cache-context-recheck/focused-tests.log
[openai-cache]: https://developers.openai.com/api/docs/guides/prompt-caching
[openai-diagnostics]: https://developers.openai.com/api/docs/guides/prompt-caching/diagnostics
[anthropic-cache]: https://platform.claude.com/docs/en/build-with-claude/prompt-caching
[context-engineering]: https://www.anthropic.com/research/effective-context-engineering-for-ai-agents

[expanded-review]: sandbox:/Users/bgaryy/code/octocodecode/AGENT-PROMPTS-TOOLS-REVIEW.md
