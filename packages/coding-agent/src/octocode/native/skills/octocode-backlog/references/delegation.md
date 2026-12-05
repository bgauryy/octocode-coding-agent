# Delegating the checks

For a large board, have read-only researcher children check batches in parallel while you keep the writes.

1. Group items by area, shared evidence and ownership so one child can reuse related code reads. Size each batch by review depth and available capacity; a complicated item may need its own brief.
2. Any child reads this repository's board from bash with `octocode backlog get <id>` and `octocode backlog list [--query <text>] [--states <state,...>]`; they change nothing, and `octocode backlog export <file>` writes the whole board as Markdown (a read-only role runs `get` and `list`, not `export`). Name the ids of its batch, and tell it to skip items outside it and not to read the agent database: item numbers repeat across repositories there. A child receives the `backlog` work tool through an explicit `agent` `item` assignment; mentioning ids in task text does not assign them. A review batch uses CLI reads without claiming its items.
3. Brief each child: read-only, no backlog writes, focused tests only. Give the checks from [grooming](grooming.md) step 2, the evidence rules from [verdicts](verdicts.md), and the ids that live sessions hold, so it skips them.
4. Ask for a structured result, so verdicts merge without rereading prose:

```json
{
	"type": "object",
	"required": ["items", "gaps"],
	"properties": {
		"items": {
			"type": "array",
			"items": {
				"type": "object",
				"required": ["id", "verdict", "evidence"],
				"properties": {
					"id": { "type": "string" },
					"verdict": {
						"type": "string",
						"enum": [
							"keep",
							"done",
							"obsolete",
							"duplicate",
							"merge",
							"promote",
							"reprioritize",
							"split",
							"release",
							"reopen",
							"ask-user"
						]
					},
					"of": { "type": "string" },
					"evidence": { "type": "string" }
				}
			}
		},
		"gaps": { "type": "string" }
	}
}
```

5. Start independent batches within available capacity; use reports to continue queued batches and avoid polling unchanged work. Then spot-check every non-keep verdict before you write it (grooming step 3). When a child kept an item without a deep check, report that item as unchecked; do not count it as verified.
