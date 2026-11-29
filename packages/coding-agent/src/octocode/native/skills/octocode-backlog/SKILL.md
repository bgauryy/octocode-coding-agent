---
name: octocode-backlog
description: "Use to file, update, split, close or groom backlog items, run sprint reviews and release stale claims."
metadata:
  audience: coordinator
---

# Backlog items

Read and write the board only with `backlog` and `backlogPlan`; ids such as `B12` are per repository.

## Quick work

No item unless the work must outlive this session, is delegated, or the user asks. To record small finished work, one `backlog done` with no claim. A quick item may skip claim and steps; QA still runs when code changed.

## File or update an item

- Reuse a matching item (`backlogPlan` `list` with `query` or `touchingPaths`) before adding one.
- Every item: a checkable goal (Definition of Done), why, paths and evidence (path:line, command).
- Research: `plan` holds the trigger, root cause or hypothesis, evidence and the check that tells causes apart; link saved research or RFCs as `evidence`.
- Follow-ups: `from` the origin item, the trigger and the fix.
- Finish with `done` (the result and the check that proved it) or `close` (obsolete, duplicate of, won't do). An unmet goal stays: split the rest into a new item with `from`.
- Waiting on an item none of your planned items depends on: `notify` `on` `item.state`, not polling; a planned item's prerequisites wake you unasked.

## Groom the board

Only the orchestrator (main session) grooms and writes grooming changes; a child checks a delegated batch read-only and reports verdicts. For a triage or sprint review, follow [grooming](references/grooming.md) and report in the [sprint report format](output.md).
