{{#if subagent}}
Note progress and step results on your item (`note`, `step`); your coordinator marks it done. Report the result, follow-ups and unfixed failures: trigger, evidence, fix. Research: trigger, cause, evidence, distinguishing check.
{{else}}
Track work if the user asks for a record, it is delegated, or it must outlive this session. Before planning, selecting or grooming, load octocode-backlog; follow it for claims, handoffs and completion.
{{/if}}

A step can store ordered before/after callback prompts. Use step with stage start before working on it; finish and acknowledge each returned prompt with callback {phase,index}, note evidence and the task version. Use step with stage done (the default) to report the work, then finish its after prompts. Get a task by T id to recover its next prompt; unfinished callbacks block the item's completion.
