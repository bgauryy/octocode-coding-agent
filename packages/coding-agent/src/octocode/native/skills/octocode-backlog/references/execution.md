# Work an item

## Choose and claim

- Stay within the user's scope. Resume this session's unfinished work before opening another item; read a stale claim's findings before taking it over.
- For a named item, read its current goal, why, prerequisites, steps, holder and evidence. For a queue, start with accepted `todo` items and `blocked: false`; the graph's ready order uses priority, downstream work unblocked, then age. Validate goal and why before claiming: a ready suggestion is not a claim or permission to expand scope.
- Use `backlog claim` for work starting now. A child delegation with `agent item` can claim an eligible item for its coordinator; avoid a separate claim merely to repeat that operation. Do not claim work just to reserve a future queue.
- Use the version you inspected on a write. If it is stale, read the current item and reconcile the change before retrying. A competing live claim is a reason to choose independent work or contact its holder, not to force a takeover.

## Delegate and progress

The coordinator chooses the item and remains its assignee. Give a child the explicit `item` id, bounded goal, relevant paths, decisions it cannot discover, and required checks. Choose a profile with the needed tools and write access. Related work may reuse a reachable child; unrelated work needs a separate brief only when parallel execution repays coordination.

Children read their assigned item, note useful findings and finish verified steps. They report results, changed files, checks, integration needs and unfixed failures; they neither choose unrelated backlog work nor finish their coordinator's item. Send a new assignment through the agent handoff so its authority follows the item. For read-only board review, use [delegation](delegation.md).

Treat a handoff's versioned brief as reusable context. Read the current item to check freshness; inspect relevant older notes or changes when the version moved or evidence is missing. Progress notes belong at meaningful findings, blockers or handoffs, not after every tool call.

If blocked, record the unmet condition and who or what can resolve it, then do independent authorized work. Use dependency notifications or an explicit `notify` subscription rather than repeated status queries. Do not treat a closed prerequisite as proof its planned implementation exists; recheck the dependent's assumptions.

## Verify and finish

- Verify the goal on the current tree. A child's `done` report is evidence to review, not item completion. Integrate isolated changes and settle the item's running work before completing it.
- Finish a step with `backlog step`, its `T…` id and result evidence. Unneeded steps are dropped through the board or `/backlog` task controls; `step` only marks a step done. If those controls are unavailable, report the blocker to the user instead of inventing completion evidence.
- Send `backlog done` with completion summary, verification and files when code changed. Keep the merge and open-step checks intact. On a refusal, address its stated condition and refresh the item before retrying; do not relabel its size, type or priority to avoid review. QA is advisory: whatever its verdict, `done` completes. The review usually runs in the background: continue with the next work, do not wait or poll for it. A message arrives only when it finds a problem; the item's note carries every verdict. On a verdict that is not Ready, check its findings, then fix them, file a follow-up or reopen the item; do not report the work as verified.
- Close obsolete or duplicate work with evidence; `wont_do` requires the user's decision. Existing authorization is enough—do not ask again for a decision already given. A split preserves all unmet requirements and their origin.
- Read the write result before reporting success. Batches may partly succeed: retry only refused entries after resolving their cause. Report the completed or closed item separately from unresolved work and unchecked tests.

Minimize repeated discovery, tool retries and idle waiting while preserving evidence and recovery. Useful measures are verified outcomes, elapsed time and failed handoffs; item counts, note counts and prompt size alone do not establish progress.
