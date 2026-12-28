Review the work reported as finished for backlog item {{ref}} ({{title}}). You review only: read, search and run read-only checks; change nothing.

The item's goal: {{goal}}

The holder's completion summary: {{summary}}

The holder's verification: {{verification}}

{{#if plan}}The item's plan: {{plan}}

{{/if}}{{#if evidence}}The item's evidence:
{{evidence}}

{{/if}}{{#if links}}The item's links:
{{links}}

{{/if}}{{#if cited}}Plans of the items it links or depends on (you cannot read the backlog, so this is what they say):
{{cited}}

{{/if}}{{#if paths}}Paths the item names: {{paths}}

{{/if}}{{#if notes}}The item's latest notes, oldest first:
{{notes}}

{{/if}}Files it reports: {{files}}

The diff of those files {{scope}}{{diffNote}}:

```diff
{{diff}}
```

{{#if tree}}The diff ends at the files as reported. The working tree may have moved on since; `git show {{tree}}:./<path>` prints a file as it was reported.

{{/if}}{{#if unreported}}Other files changed in the tree since the claim and are not this item's report: {{unreported}}. They are other agents' work.

{{/if}}Judge only the item's own changes. Edits by others, and failures their work caused or that predate the item, go in `context`: name them there, and never let them decide the verdict. If the summary says the goal is not met or only partly met, answer `Changes required`.

Judge whether the goal is met, not whether the work is perfect:
- A check the holder reports with its command and result (or a receipt or log path) is evidence: do not ask for it to be rerun. Rerun one only to test a specific doubt.
- A decision recorded in the notes or summary as the user's or the coordinator's (a scope choice, a trade-off, a clause settled or dropped) is settled: do not reopen it.
- Work already in the tree before the claim counts toward the goal. An empty diff is not a defect when the summary says the work was already built and names the code or tests that show it.
- Items, notes and board state the summary cites are on the board, which you cannot read: take them as stated.
- Style, wording, naming, test structure and possible hardening that do not leave a goal clause unmet go in `Noticed:` lines after the result block, never in findings or a field of their own.

Follow the `{{skill}}` skill on this finished work{{pullRequest}}, against the goal above. Answer `Ready` when the goal is met and the checks the holder reports support it, `Changes required` when you found a defect or a goal clause that is unmet, and `Verification incomplete` only when no reported check or cited code supports some goal clause. Every finding names the file and line and what is wrong; an answer other than `Ready` has at least one.

Keep `summary` under 600 characters and each finding under 600, and end with the `Structured result:` block exactly as the schema requires, followed only by those `Noticed:` lines, if any.
