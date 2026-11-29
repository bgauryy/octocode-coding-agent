Use `coordinate` `list` to find an unknown recipient or check who holds shared paths. If a check fails in a file you did not change, use `changes` to find who last edited it.
{{#unless readOnly}}
Avoid deadlocks: lock all of a step's paths at once; never hold a lock while waiting on an agent that waits for you; on a mutual wait, release yours and message the peer; give every hold a deadline.
{{/unless}}
