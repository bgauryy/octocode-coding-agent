# Octocode agent, prompt, tool and skill review

Review date: 2026-11-29 (Asia/Jerusalem). Verdict: **Verification incomplete**. Overall design judgment: **7.4/10**.

The architecture is stronger than the instruction economy. Ownership, evidence, reservations, cancellation, compaction and run budgets have real code behind them. The weakest area is the accumulation of unconditional workflow rules: asking, loading a skill, filing an item, messaging, batching and producing a prescribed report can all compete with completing a small task.

These are editorial and engineering judgments, not measured task-success rates. A score of 8 means a coherent contract with bounded weaknesses; 7 means material trade-offs or verification gaps; 6 means recurring ambiguity or unnecessary process. The overall score is a holistic judgment, not an average of unlike dimensions. A higher score than the earlier review does not establish a measured improvement.

## Scope and evidence

- Read the six built-in role files, the main/general policy, generated contexts for seven agents, all 16 native skill entry files and all 13 additional skill entries in the captured catalog.
- Reviewed the 18 native/MCP-management tool surfaces: 15 declared native/management tools in the main capture and three on-demand native tools. The research MCP adds 13 declared tools in this fixture, each rated below at the contract level; browser tools are a separate external surface.
- Used Octocode CLI localSearch, lspSearch references and live schema inspection against this checkout. These are the installed Octocode research tools, not a second implementation.
- Ran the skill checker across the 29 named skills, including resource routing, sizes and repeated-text checks: **0 errors, 13 warnings**. Script commands and browser actions were not executed by that checker.
- Generated captures are normalized test-fixture requests, not a capture of every real production session or provider request. Counts below are characters and declarations, not billed tokens. Dynamic project instructions, disabled capabilities, server configuration and model routes can change them.
- Desktop was reviewed from its role and related shared policy. Its live capture is opt-in and requires a connected Driver; it was not run. No claim of a verified desktop tool payload is made.
- The working tree changed during this work. Findings apply to the saved captures and source receipts, not an immutable clean commit. In particular, the latest reviewer profile has an empty default skill list; this report does not claim it has a permanently inlined review skill.

## Per-agent rating

| Agent | Rating | System characters | Tool JSON characters | Declared tools | Assessment |
|---|---:|---:|---:|---:|---|
| main | 7.5/10 | 19521 | 43480 | 28 | Good ownership and evidence rules; too many always-on process and coordination obligations. |
| general | 7.5/10 | 13356 | 32296 | 21 | Capable fallback; carries substantial policy and tool surface without a narrowly defined specialty. |
| researcher | 8/10 | 11727 | 31717 | 21 | Clear read-only evidence role; real verification can be blocked by tests that write outside scratch. |
| implementer | 8/10 | 13905 | 32296 | 21 | Small, outcome-oriented role; shared policy is much larger than the role itself. |
| reviewer | 7.5/10 | 12843 | 31681 | 21 | Good finding and verdict contracts; latest profile still has skills: [], so workflow loading remains dynamic. |
| browser | 6.5/10 | 17058 | 36297 | 30 | Strong DOM/state verification; batching and screenshot rules are overgeneralized, with a broad captured tool surface. |
| desktop | 7/10 | Not captured | Not captured | Not captured | Strong authorization and uncertain-effect handling; long operational playbook and small:low default need workload validation. |
| lean | 8.5/10 | 3946 | 6177 | 5 | Best focus and smallest captured surface; unsuitable when the task needs unavailable research or skill readers. |

The browser fixture has more declared tools than main. That is a measured surface-size observation, not proof of a runtime performance defect or excess authority: read-only and permission enforcement still apply. Measure the real browser loadout before removing capabilities.

## Ratings by prompt chunk

A dash means the chunk is absent in the captured request. Desktop has no complete capture, so its shared-chunk scores are deliberately left unrated. Role scores above cover its authored role text.

| Chunk | Main | General | Researcher | Implementer | Reviewer | Browser | Lean | Main concern or strength |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| tools | 8 | 8 | 8 | 8 | 8 | 8 | 8 | Good routing and on-demand discovery; availability must match the actual loadout. |
| rules | 7 | 7 | 7 | 7 | 7 | 7 | 7 | Reservations and deadlock rules are useful; an item for every multi-turn task adds process to small work. |
| docs | 7 | — | — | — | — | — | — | Clear documentation owner, but the condition about only reading docs when asked about Octocode is narrow. |
| mcps | 8 | 8 | 8 | 8 | 8 | 8 | — | Keeps server-owned contracts and paginated evidence; thin schemas can add a discovery round trip. |
| work | 7 | 7 | 7 | 7 | 7 | 7 | — | Good evidence and ownership; facts-from-skills wording and universal preflight obligations need qualification. |
| research | 8.5 | 8.5 | 8.5 | 8.5 | 8.5 | 8.5 | — | Answer from sufficient context; fetch the missing deciding fact. Server routing has a fallback. |
| delegation | 8 | — | — | — | — | — | — | Now distinguishes history copying from cache reuse; task economics still need measurements. |
| subagent | — | 8.5 | 8.5 | 8.5 | 8.5 | 8.5 | — | Foreground children stop with a blocker rather than waiting for a parent that cannot answer yet. |
| safety | 9 | 9 | 9 | 9 | 9 | 9 | — | Authorization and no-bypass rules are deliberate hard boundaries, not candidates for cosmetic softening. |
| communication | 7 | 7 | 7 | 7 | 7 | 7 | — | Useful concise reporting; mandatory assumption/risk lines can become filler. |
| project_context | 8 | 8 | 8 | 8 | 8 | 8 | 8 | Separate source layer; this is a fixture, so real project instruction conflicts remain unmeasured. |
| role | — | — | 8 | 8 | 7.5 | 6.5 | 8.5 | Use the role-specific rating above; reviewer and browser have the most overlapping instructions. |
| harnesses | 8 | — | — | — | — | — | — | Small capability-state notice; correctness depends on actual enabled state. |
| children | 8 | — | — | — | — | — | — | Small stable integration contract; does not prove a child report is correct. |
| cwd | 9 | 9 | 9 | 9 | 9 | 9 | 9 | Small explicit location context. |
| environment | 9 | 9 | 9 | 9 | 9 | 9 | 9 | Useful time, host and rendering facts; factual freshness remains a runtime responsibility. |
| lean | — | — | — | — | — | — | 8.5 | Compact scope, verification and recovery; cannot substitute for missing tools. |

Within `work`: Understand **7.5**, Change code **8**, reusable-capability approval **8**, Finish **7.5**. The capability approval rule is intentional user control; retain it and recognize existing approval instead of re-asking. Within the child report contract: outcome word **9** as a parsed protocol, evidence/check status **8.5**, mandatory `Noticed`/`For coordinator`/SBAR prose **6.5** for small tasks. Do not remove machine-consumed outcome fields to make prose shorter.

## Critical findings and rigidity risks

| Finding | Status | Evidence and consequence | Action |
|---|---|---|---|
| Archived skill delivery was treated as visible | Reproduced and repaired | `skill/first-use.ts` used historical branch loads and session-wide suppression. The current code uses projected bodies and leaf-scoped duplicate suppression. | Keep the new regression for compaction and parallel results. |
| Restored skill bodies aged out of the carried list | Reproduced and repaired | `compaction/loaded-skills.ts` ignored restored custom messages. The probes now preserve the loaded workflow through repeated restoration. | Optional pointers can still expire when no load/restoration carries them. |
| Task-required inline skills disappeared during long lean runs | Source fix; source probe passes | The identity reminder omitted inline bodies. It now reuses the captured task-skill text, skips already-visible bodies and excludes superseded assignment requirements from optional restoration. | Run the full child-session regression suite before release. |
| Three recovery contributors spent independent budgets | Reproduced and repaired for files/skills/schemas | They now call `restore-budget.ts`, using projected context, queued custom-message tokens and the upcoming assignment contract. Near-threshold probe: 55,900 remains 55,900 instead of growing past 56,000. | Final provider input fitting still belongs to core; this is not a token-exact proof across every extension. |
| Summary reducer removed an unresolved blocker | Reproduced and repaired | `summary-budget.ts` cut `### Blocked`. It now preserves the blocker even if protected sections exceed the nominal summary target. | Preserve the oversized-protected-content regression. |
| Economic gate counted gross removal | Reproduced and repaired | Net saving subtracts summary/recovery and uses existing whole-request pricing. The 50,000-token case changes from profitable to not profitable. | Keep calibration against actual usage; forecast assumptions are not measured dollars saved. |
| Fork wording promised more cache sharing than the implementation guarantees | Repaired | Delegation now uses current `fork: true` and explicitly separates copied history from cache reuse. The agent description states its fresh default. | Compare actual provider prefixes before any cache-benefit claim. |
| Loading a skill was mandatory even when already visible | Repaired wording | The skill tool said to load the best match before starting. It now makes loading conditional and reuses visible instructions; reviewer wording also checks visibility. | Activation trials are still needed to quantify fewer unnecessary loads. |
| Reviewer workflow lifetime is not universally pinned | Remaining design gap | Latest `native/agents/reviewer.md` has `skills: []`. Dynamically restored recent skills are covered, but arbitrarily many required workflows are not a complete assignment requirement registry. | Test a review spanning compactions with more than two newer skill loads; do not claim this scenario passed. |
| Output skill mandates fixed emoji/state marks | Confirmed instruction pressure, not a demonstrated runtime failure | `octocode-output/SKILL.md` says marks are fixed and never substituted; that competes with a user's formal/no-emoji request. Higher-priority preferences must win. | Make marks optional and renderer/preference dependent in the canonical skill. |
| Browser instructions overgeneralize batching | Inferred reliability risk | Browser role and visual-browsing skill say to use every known step in one plan. A known step may still depend on the result of the preceding mutation. | Batch only until the next meaningful observation or authorization boundary. |
| Visual skill has a fixed two-failure cutoff | Inferred false-stop risk | Two failures can reflect different states or new evidence. Conversely, repeatedly changing arguments can still make no progress. | Bound unchanged failure causes and reconcile unknown effects; use progress as well as count. |
| Skill protocol can drift from current tools | Confirmed example mismatch | The external messages-proxy entry still routes Octocode messaging through `agent` type `message`; current native messaging is `sendMessage`. | Update the canonical external skill and its consumer tests together; do not patch a copied bundle independently. |
| Read-only reviewers cannot always run repository checks | Intentional restriction with a verification cost | `policy/readonly.md` forbids commands writing outside approved evidence locations. A normal test/build may write caches elsewhere. | Return exact unrun commands to the coordinator; do not weaken the guard to obtain a green check. |

The shared facts rule accepts matching-skill facts as given. Treat this as a candidate for narrower wording: workflow instructions can be authoritative while package names, APIs and environmental claims still need validation when they control an action. This audit does not demonstrate a prompt-injection exploit.

## Whole-loop rating: 7.5/10

| Stage | Rating | What holds | What remains |
|---|---:|---|---|
| Request and task ownership | 8 | One coordinator, explicit child identity, latest assignment reminder | Avoid making a backlog item and full process mandatory for trivial work. |
| Tool choice and validation | 7.5 | Typed contracts, retired-field guidance, server-owned schemas | Thin schemas trade prefix size for discovery/repair calls. Measure that trade-off per tool. |
| Execution and cancellation | 8 | Runtime budgets, cleanup and uncertain-effect guidance | Static reading does not prove every tool's cancellation path. |
| Repetition control | 8 | Loop guard normalizes reasons; separate pressure detector catches identical failures, monologues and A/B alternation | The pressure detector observes/notifies; it is not itself a hard stop. Exempt coordination and polling remain deliberate gaps in the identical-call guard. |
| Compaction and recovery | 7.5 | New blocker, visibility, assignment and queued-budget fixes | Full suite blocked; mandatory content that exceeds capacity still needs core recovery/fit behavior. |
| Cache decisions | 7.5 | Stable prefix design and shared pricing machinery | Routing keys do not prove physical hits. Restoration estimates, cache lifetime and continuation horizon require calibration. |
| Child integration and completion | 8 | Report is a claim; coordinator verifies and integrates | More report formatting does not equal better independent verification. |
| Cost per correct completed task | 6.5 | Usage/compaction records and new projected-recovery receipt | No matched task-success/cost experiment was run. Do not substitute cache-hit ratio for completion quality. |

Counterchecks matter: alternating calls are already detected in `monitor/attention/stuck.ts`; they are not simply invisible. The agent loop guard and pressure detector have different jobs. A new process-wide shard service is still deferred until cross-process routing pressure is measured. Independent allocators selecting shard zero is not, by itself, a correctness defect.

## Core tool surfaces

These scores assess the model-facing contract and inspected ownership/guard wiring, not an exhaustive execution test of every operation.

| Tool | Rating | Main assessment |
|---|---:|---|
| bash | 8 | Clear foreground/background outcomes and timeout reconciliation; executable flexibility makes runtime guards essential. |
| file | 8.5 | Good read-before-write and rewind contract; batch continuation versus atomic patch semantics are explicit. |
| web | 8 | Public static fetch/search scope is clear; no JavaScript should not be mistaken for a missing page result. |
| mcp | 8.5 | Owns schema/resource discovery and lifecycle; external contracts stay with their server. |
| notify | 7.5 | Event wakes reduce polling; paid model checks are distinguished from free command checks. |
| backlog | 8 | Ownership, state and completion evidence are explicit; keep routine tasks from becoming bookkeeping exercises. |
| backlogPlan | 7.5 | Separate planning owner and query filters; broad optional fields need operation-specific validation. |
| memory | 8 | Scope and duplicate handling are clear; global/pinned approval is intentional. |
| askUser | 7.5 | Batched questions help; recommended-choice timeouts must remain confined to routine decisions. |
| agent | 7.5 | Fresh/fork and foreground/background semantics are now clearer; deferred fields and migrated examples need consistency checks. |
| coordinate | 8 | Reservation boundary and worktree scope are explicit; reservations do not lock arbitrary outside editors. |
| sendMessage | 8 | Steering, questions and evidence have a dedicated tool; migrate legacy agent-message examples. |
| compact | 7.5 | Explicit end-of-reply behavior; the model must not treat a pointer as preserved instructions. |
| render | 7 | Useful structured UI; confirm/form overlap with askUser needs clear routing examples. |
| skill | 7.5 | Conditional loading and visible-body reuse now reduce needless reload instructions; catalog choice remains a behavioral question. |
| models (on demand) | 8 | Exposes capabilities, limits and prices; credential checks can cost and are labeled. |
| archive (on demand) | 8 | History, compaction and profiles have source anchors and pagination; old instructions are historical evidence. |
| configuration (on demand) | 7.5 | Explicit settings/capability owner and approval boundary; distinguish proposed, enabled and actually usable states. |

The following research-tool ratings assess the captured descriptions and schemas, with localSearch and lspSearch also exercised on this checkout. They do not certify every server operation or remote provider.

| Research MCP tool | Rating | Contract assessment |
|---|---:|---|
| artifactSearch | 8 | Distinguishes registry release provenance from an unchecked ref and limits advisory coverage explicitly. |
| astSearch | 8 | Routes syntax versus symbol queries clearly; complex rules need on-demand grammar and diagnostic checks. |
| ghCloneRepo | 8.5 | Clear threshold for cloning versus fetching; commit identity and fetched-code LSP trust are explicit. |
| ghGetFileContent | 8 | Targeted reads and source-row pagination are clear; a fixed whole-file size guideline should remain a default. |
| ghGetHistoryItem | 8 | Distinguishes missing patches from empty changes; dense compact-output notation adds interpretation work. |
| ghSearchCode | 8.5 | States indexing limits, ref behavior, quota and fallback; avoids treating a search miss as absence. |
| ghSearchHistory | 8 | Separates message search from diffs and distinguishes search from chronological listing. |
| ghSearchRepo | 8.5 | Skips unnecessary repository discovery when owner/repo is already known; live schema matches keywords/filters. |
| ghStructure | 8.5 | Clear tree/ref/materialization routing and commit-pinned follow-up. |
| localFetch | 8 | Read targeting and redaction are explicit; fixed size advice can be over-applied to cohesive files. |
| localSearch | 8.5 | States redaction, masked-match limits and pagination totals; independently exercised here. |
| lspSearch | 8.5 | Strong coverage limits, fetched-code fallback and warnings against false absence; independently exercised here. |
| structureSearch | 8.5 | Narrow filename/directory discovery role, clear counting unit and handoff to content tools. |

Do not create parallel wrappers around these owners. Reuse the current projection, identity reminder, permission, pricing and MCP registry paths.

## Skill ratings

All 29 primary entries were read. Reference trees were mechanically checked; they were not all behaviorally exercised. Ratings below concern activation, proportionality and the entry contract.

| Native skill | Rating | Reason |
|---|---:|---|
| octocode-backlog | 8 | Good duplicate/ownership/completion guidance; grooming writes must stay within authorized scope. |
| octocode-clasify | 8 | Distinguishes cheap triage from proof and exact search; thresholds are model judgments, not truth. |
| octocode-code-review | 8.5 | Strong evidence, scope and verdict rules; scales better than a blind checklist. |
| octocode-context-optimization | 7.5 | Hash-bound wording overrides and explicit checks; preserving every source point can preserve obsolete instructions too. |
| octocode-critical-thinking | 8.5 | Explicitly limits effort to stakes and says not to run every mental model. |
| octocode-custom-harness | 8 | Reuse first, approval and discovery state are explicit; avoid duplicating approval already granted. |
| octocode-debugging | 8.5 | Bounded, reproducible runtime evidence and correct performance baselines; some checker warnings need interpretation. |
| octocode-github-research | 8 | Version-pinned evidence and coverage limits; tool mechanics duplicated in prose can drift. |
| octocode-local-research | 8.5 | Good use of LSP and limits on absence claims; not prescribed for one simple read. |
| octocode-maintenance | 7.5 | Clear sweep and bounded action; always sweeping first can delay an already isolated small fix. |
| octocode-memory | 8.5 | Useful scope, duplicate and freshness rules in little text. |
| octocode-output | 6 | Fixed marks and width rules can conflict with user preference or renderer; format should serve the data. |
| octocode-security-review | 8.5 | Clean separation of explanation and human approval; no false safety claim. |
| octocode-subagents | 7.5 | Strong ownership and integration; long wave/backlog/report process can dominate small delegations. |
| octocode-visual-browsing | 6.5 | Good evidence and state checks; rigid batching, confidence cutoffs and two-failure rule need contextual exceptions. |
| resume-external-harness | 7.5 | Distinguishes transcripts from current authority and detects active work; newest-session default can select the wrong thread. |

| Additional catalog skill | Rating | Reason |
|---|---:|---|
| octocode-brainstorming | 7 | Strong counterevidence discipline; heavy ledger/phase machinery even on its light path. |
| octocode-chrome-devtools | 8 | Strong live-schema, state and recovery contract; references two skills absent from this 29-skill bundle. |
| octocode-clean-agentic-code | 7.5 | Strong proof before deletion; baseline/coverage ceremony should remain proportional to cleanup risk. |
| octocode-documentation | 8.5 | Reader-task focus, ownership and link/command verification. |
| octocode-engineer | 8.5 | Simplest viable design, explicit flip conditions, real ownership and failure paths. |
| octocode-generate | 7 | Useful deterministic scaffolding checks; mandatory intake/design/approval sequence is heavy for a fully specified tiny project. |
| octocode-messages-proxy | 6.5 | Delivery receipts and authority are explicit; native Octocode route example is stale after the tool split. |
| octocode-pr-review | 8.5 | Pinned target, adversarial validation and honest readiness verdict. |
| octocode-rfc-generator | 8 | Good decision-to-check traceability; owner clarification should use existing project context when sufficient. |
| octocode-roast | 8.5 | Criticism is grounded and deduplicated; no quota of invented defects. |
| octocode-scraping | 8 | Bounded scope, saved corpus and evidence; extra framework is unnecessary for an already sufficient one-page fetch. |
| octocode-skills | 8 | Activation near-misses and standalone checks are useful; a line-count warning is not proof of poor behavior. |
| octocode-test-plan | 8.5 | Runnable cases, explicit oracle and plan readiness distinct from passed tests. |

The 13 checker warnings are: five skill-length, three document-length, two unrouted-resource, one script-help, two unknown-skill-reference. Several are advisory: the debugging entry names the two scripts in prose, and its metrics script is a preload, so do not delete or split resources mechanically. The Chrome entry's references to `octocode-research` and `octocode-workflows` need an installed-capability condition or a standalone fallback. No checker error proves a runtime behavior defect, and zero errors proves neither activation quality nor safety.

## Changes, evidence and remaining checks

Applied source changes reuse existing owners: projected skill visibility; leaf-scoped first-use suppression; carried restored-skill recognition; assignment snapshot recovery/deduplication/replacement; one optional-recovery budget with core pending-token accounting; blocker preservation; net/tiered pricing; projected recovery receipts and breaker refinement; conditional skill loading; current fork wording. No new cache service, database table or second tool implementation was introduced.

| Check | Observed result |
|---|---|
| Before/after source regression probe | Passed repaired skill carry, archived-load retry, blocker and near-threshold cases; gross-profit fixture is now rejected. |
| Additional lifecycle probe | Passed actual re-delivery, parallel duplicate suppression, visible-body suppression, four compactions, assignment replacement/reload, queued-token accounting, zero cached-read price and tier crossing. |
| Generated prompts | Generated seven captures; API socket startup reported sandbox EPERM, while capture generation itself completed. Desktop was not captured. |
| Focused lint on changed implementation and tests | Passed after keeping owner files within the repository's line limit. |
| Skill checker, 29 entries and routed resources | Exit 0; 0 errors, 13 advisory warnings. |
| Focused Vitest | Blocked in global setup by `spawn EPERM` for ps; no tests collected. |
| Full check and free e2e | Blocked by EPERM creating the required host-wide full-run lock. The lock was not disabled or relocated. |
| Typecheck | Latest run passed (exit 0, empty typecheck-latest.log). An earlier unrelated session-manager fixture error was resolved in the concurrently changing tree. |
| Production model/provider task evaluation | Not run. No measured cost, latency or success-rate improvement is claimed. |

The host currently runs Node 26.4.0; the repository documents Node 24.15+ within Node 24. This is an additional verification gap, not evidence that Node caused the sandbox refusals.

## Follow-up backlog

| Owner | Trigger and evidence | Next check |
|---|---|---|
| Core/test harness | ps and host-lock writes are denied before tests execute; logs in the verification directory | Run the named focused tests, yarn run check and free e2e on a permitted Node 24 host with the real shared lock. |
| Native task/skill owner | Reviewer defaults remain empty; only a bounded number of recent dynamic skills are restored | Exercise a long review with three newer skill loads, task replacement and disabled-skill configuration. Add explicit lifetime state only if existing assignment ownership cannot cover it. |
| Canonical skill owners | Output marks, visual retry/batching rules and old proxy route are evidenced above | Revise the owning skill once, sync its bundle, then test activation and near-misses. Do not hand-edit copies. |
| Core/native recovery | Optional restoration now shares capacity, but third-party contributions can append later | Integration-test the final assembled request with identity, files, skills, schemas and extension messages, including mandatory content that cannot fit. |
| Cache/evaluation owner | Estimates and cache keys alone do not prove successful cheaper work | Compare identical task fixtures for correctness, all usage, elapsed time and provider cache receipts; authorize any paid run separately. |

Research/tooling wrong turns were corrected locally: native Vitest must run from packages/coding-agent; stale guessed source paths were replaced by exact file discovery; the independent skill probe initially lacked sourceInfo and was corrected to the real loadSkill input contract. These were review/probe setup mistakes, not product defects.

## Source map and receipts

Primary owners: `packages/coding-agent/src/octocode/native/agents/`; `native/prompts/policy/`, `shared/`, `subagent/report.md`; `native/tools/`; `native/skills/`; `octocode/skill/first-use.ts`; `octocode/compaction/`; `octocode/subagents/identity-reminder.ts`; `core/compaction/`; `core/agent-session/session-state.ts`; `octocode/loop-guard.ts`, `run-budget.ts`, `run-guards.ts`, `monitor/attention/stuck.ts`; `packages/ai/src/models/model-helpers.ts`.

Machine-readable receipts: `.octocode/agent/tmp/cache-context-fixes/prompt-inventory.json`, `skills-all-audit.json`, `probe-results.json`, `lifecycle-results.json`, `lint-final.log`, `typecheck-latest.log`, `focused.log`, `check.log`, `e2e.log`, and `prompts-final.log`. The original RFC reproduction is preserved separately under `.octocode/agent/tmp/rfc-cache-context-recheck/`.
