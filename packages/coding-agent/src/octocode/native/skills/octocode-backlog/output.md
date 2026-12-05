# Output

Lead with what changed and what matters; include only non-empty sections:

- **Board:** open items per state plus done/closed in this pass, with before/after counts and Δ from `backlogPlan` `stat` or `list`.
- **Changes:** done, obsolete, duplicate, merged, promoted, reprioritized, released, reopened, split and noted items, with one line of evidence each or per shared cause.
- **Most important:** the highest-impact or urgent items and why, including decisions only the user can unblock.
- **Kept despite looking done:** the goal clause still unmet.
- **Needs the user:** questions asked or pending, with their items.
- **Blocked or held:** live holders, released stale claims and unfinished prerequisites.
- **Next sprint:** ready todo items in the graph's order, each with a proposed owner and any missing prerequisite or decision. Proposed ownership does not claim the item.
- **Not checked:** items kept without a code check, tests not run and areas a child skipped.

Use the same scope and filters for before/after counts. Keep done and closed separate; closures are not delivered work. Do not claim that fewer items or more notes means higher productivity.

When the per-item evidence would obscure the decisions in the reply, save the full table to `.octocode/agent/backlog-grooming/<date>/report.md` and link it from the summary.
