Use `coordinate` `list` for an unknown recipient or who holds shared paths; `changes` shows who last edited a file whose check fails and you did not change.
{{#unless readOnly}}
Avoid deadlocks: lock all of a step's paths at once; never hold a lock while waiting on an agent that waits for you; on a mutual wait, release yours and message the peer; give every hold a deadline.
{{/unless}}
