# Search and history

Choose the evidence source for the question. Check the current repository before using an item id. Tools take a `reason`; examples below show only the routing fields.

| Question                                             | Route                                                                                                                                                                                                              |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Which item covers this symptom, symbol or phrase?    | `backlogPlan` with `op: "list", query: "retry windows"`. This is ranked text search, not regex or a literal-substring guarantee. Start with distinctive terms; narrow by type, epic or states.                     |
| Which items touch this file or directory?            | `backlogPlan` with `op: "list", touchingPaths: ["packages/db/src/"]`. Use repository-relative files or directories; paths, evidence, links and completed files can match.                                          |
| What changed on this item?                           | `backlog` with `op: "get", id: "B12", changes: true`. Ordinary get shows recent notes; follow Next for older notes and changes relevant to the question. Its latest audit rows are not the complete audit history. |
| Why did an earlier session choose this approach?     | `archive` with `op: "search", source: "sessions", keywords: "retry windows"`; open a result with `op: "get", id: "<returned anchor>"`. Verify old conclusions against current code.                                |
| Where did an exact pattern occur in session history? | `archive` with `query` as a case-insensitive regex. Escape regex punctuation for literal text; narrow with `sessionId` or `since` and follow its cursor.                                                           |
| When did source code change?                         | `git log --follow -- path/to/file`; `git log -S 'literal' -- path/to/file` for changes in occurrence count, or `git log -G 'regex' -- path/to/file` for matching changed lines. Read the matching diff.            |

## Scope and coverage

- A text query searches every state unless states are supplied. A path-only listing defaults to open work. For previous fixes or duplicate checks, pass `states: ["backlog", "todo", "ongoing", "done", "closed"]` explicitly.
- Follow the returned Next call with its filters intact when the answer needs more results. For a full groom, cover the entire requested set; for one decision, stop once the evidence settles it.
- `archive.file` is a history file or folder, not a source-code path. To find mentions of `src/foo.ts`, put it in keywords or an escaped query; read today's source with the available file-search tools.
- The web board is useful for inspecting cards, steps and audit history. Its search uses different matching rules; use the backlog tools for reproducible related-work searches and compare the actual items before calling them duplicates.
- Empty results, incomplete archive coverage or one failed term are not proof of absence. Check alternate names, path moves and the relevant states. Report remaining coverage gaps instead of scanning unrelated history.

Keep useful findings as source links or a concise note on the existing item. Copy the decision and evidence needed for the next action, not entire transcripts.
