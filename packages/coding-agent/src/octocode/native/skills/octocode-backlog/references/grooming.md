# Groom the backlog

Bring the requested scope up to date with the code, live sessions and the user's decisions: every `backlog` item for proposed-item triage, every open item for a full groom. Never query the shared database directly.

## 1. Snapshot

1. Run `octocode backlog groom` with `bash` first. Judge its flagged stale claims, finished epics, gone paths, likely duplicates, and blocked or idle items before anything else; do not redo its mechanical checks.
2. Take before-counts from `backlogPlan` `stat` with explicit states and filters for the requested scope. List that same scope and follow every Next page; use [search and history](search.md) to find related work outside it.
3. Run `coordinate` `list`. An item a live session holds remains theirs: note findings on it; contact the holder when coordination is needed and messaging is authorized.
4. Read items in batches with `backlog` `get`: goal, why, paths, evidence, plan, notes, steps, prerequisites, and ages. Add `changes: true` when investigating earlier decisions or replaced fields, and page until the relevant evidence is covered.
5. For a board whose independent areas repay parallel review, delegate read-only batches per [delegation](delegation.md); you apply every change.

## 2. Check each item

Take the goal literally: every "Done when" clause, named test, platform and approval must hold. Read [states](states.md) for columns, marks and allowed changes.

| Check     | How                                                                     | Signal                                                                                         |
| --------- | ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| State     | Column, marks, open steps                                               | Wrong column, stale claim, blocked item proposed for execution, done parent with open children |
| Timing    | Ages from `get`; `git log --since="<updated ISO>" --oneline -- <paths>` | Code changed after the last update; idle ongoing work; untriaged proposals                     |
| Relevance | Read current paths/symbols; rerun the cited focused test when needed    | Fixed or gone problem, or an unmet goal                                                        |
| Overlap   | Search `touchingPaths`, `query`, `underEpic`, origin and verification   | Duplicate, redundant items to merge, a child folded into its parent, or covered follow-up      |
| Value     | Impact, urgency, risk, unblocked work and stated user priorities        | Priority and importance ranking; not ease or age alone                                         |
| Research  | Read saved findings, links, notes and completion                        | Answered question to finish, or a decision for the user                                        |
| RFC       | Read the linked RFC's status, decision and slices                       | Accept and slice, ask when pending, close when rejected or superseded                          |
| Owner     | Live holder and capable owner: you, child, session or user              | Assign, or note the missing decision, prerequisite or platform                                 |

Give each item one verdict with path:line, command output or report evidence; see [verdicts](verdicts.md). Similar titles or shared files alone do not prove redundancy.

## 3. Apply

1. Spot-check every non-keep verdict yourself. A child's verdict is a claim; partial evidence means keep and note the gap.
2. Apply supported changes in the same pass, including user answers; do not leave evidence-backed merges, closures, promotions or notes as recommendations.
3. Write through the tools: one item per `backlog` call, field/state batches through `backlogPlan` `edit`. Every close, done or reopen states its evidence. Never weaken a goal; split an unmet remainder with `from`.
4. Merge redundant items per [verdicts](verdicts.md#merging-redundant-items): update the survivor first, preserve every distinct requirement and useful link, then close absorbed items as duplicates of it.
5. For research, record the conclusion and saved findings. For an accepted RFC, link the RFC and add slices under its epic.
6. `note` what changed, what holds, and what remains when a check informs later work but changes no state, and whenever an item stays blocked or held. Notes are allowed on items held by others.
7. Apply decisions the user already authorized. Batch unresolved user-owned decisions (won't-do, priority conflicts, scope-changing merges, RFC acceptance, paid runs) into one `askUser` call of at most 4; leave those items unchanged until answered.

## 4. Assign

Follow [work selection and execution](execution.md) for authorized work starting now. A grooming request alone does not authorize implementing every item: propose owners for the remaining queue. Promote accepted, unowned items to todo; accepted work may still have prerequisites and must wait before claiming.

## 5. Report

Use [output](../output.md): before/after counts, applied changes and evidence, the most important items, user decisions, blocked/held work, ready next work and unchecked scope.

Finish the pass when every item in scope is accounted for with an evidence-backed verdict or an explicit held, pending or unchecked status; authorized changes have been spot-checked and written; and after-counts come from a fresh `stat` with the same filters. Call the scope fully verified only when no item remains unchecked. Name unresolved decisions and controls that were unavailable.
