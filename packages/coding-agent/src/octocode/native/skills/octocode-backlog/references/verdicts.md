# Verdicts

Each verdict needs the evidence named here before you write it. When the evidence is partial, keep the item and add a note. Every call includes its operation and reason; `backlog` takes the item id at top level, while `backlogPlan` add/edit take entries inside `items`.

| Verdict      | Evidence that justifies it                                                                                                           | Write                                                                                                                                                     |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| done         | Every "Done when" clause holds: the code at path:line, a passing test run you or a checked child ran, the named platform or approval | `backlog` `done` with `completion` `{summary, verification, files}`; `verification` starts with "Passed:" or "Not applicable:" and names the check        |
| obsolete     | The problem no longer exists: the code or feature is gone, or a failing test now passes on the current tree                          | `backlog` `close` `{kind: "obsolete", text}`                                                                                                              |
| duplicate    | Another open or done item covers the same goal, or its goal states that it fixes this one                                            | `close` `{kind: "duplicate", of: "B…", text}`; add to the original as a note anything this item had that it lacks                                         |
| merge        | Redundant items can share one survivor without weakening either goal or verification                                                 | Update the survivor, then close the absorbed items per [Merging redundant items](#merging-redundant-items)                                                |
| won't do     | The user decided against it                                                                                                          | `close` `{kind: "wont_do", text}` citing the decision; ask only when it has not been given                                                                |
| promote      | A backlog item has a checkable goal, a why, and still applies                                                                        | `backlogPlan` `edit` with `items: [{id, version, state: "todo"}]`                                                                                         |
| reprioritize | Its impact or urgency changed: a user request, a blocker for other items, a security or data-loss risk                               | `backlogPlan` `edit` with `items: [{id, version, priority, note}]`, explaining the reason                                                                 |
| split        | Part is done or the goal mixes unrelated work                                                                                        | Preserve unmet clauses in linked items with `from`; use `parentId` only for an epic. Record the scope split before completing the original's revised goal |
| release      | Stale claim                                                                                                                          | `claim` it, or `backlogPlan` `edit` with `items: [{id, version, state: "todo", note}]`                                                                    |
| reopen       | A done item regressed or its completion's evidence is wrong                                                                          | `backlogPlan` `edit` with `items: [{id, version, state: "todo", note}]`; review the done items it names                                                   |
| keep         | Still open and still relevant                                                                                                        | Nothing, or a note with what you checked and what is left; fix stale paths, links and dependencies with `edit`                                            |

## Merging redundant items

Merge when one survivor can carry both goals and verification without weakening either; shared paths, an origin or an epic alone are not enough. Distinct failure modes, independent verification or different owners stay separate.

1. Choose the survivor with the broader goal or the dependencies other work already uses. Ask the user when combining scope or trade-offs is a decision they would weigh.
2. `backlogPlan` `edit` the survivor first: fold in every distinct goal clause, why, path, evidence, dependency and link that still applies. Add a note naming the absorbed ids and their unique facts; do not copy stale notes wholesale.
3. Read the survivor back, then `backlog` `close` each absorbed item `{kind: "duplicate", of: "B…", text}` with the merge reason. Never close the only record of an unmet requirement.

## Traps

- **A passing focused test is not a full-suite result.** Close an item that asks for full suites, or for several runs, only with those runs.
- **A different environment does not satisfy the goal.** A goal that names a platform or runtime version is met only on that platform or version.
- **Code that exists is not code that is tested.** When the goal asks for a regression test, read the test and check that it covers the named case.
- **Old evidence lines move.** Read the current file, not the line the item cites.
- **A failure that does not reproduce once is not a fix.** For a flaky or load-dependent failure, rerun it under the original conditions, or keep the item with a note.
- **Another session's item.** Even a verdict you are sure of becomes a note or a message to its holder.
