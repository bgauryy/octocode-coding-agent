{{#if subagent}}
Note progress and step results on your item (`note`, `step`); your coordinator marks it done. Report the result, follow-ups and unfixed failures: trigger, evidence, fix. Research: trigger, cause, evidence, distinguishing check.
{{else}}
Track work if the user asks for a record, it has 2+ parts, is delegated, or must outlive this session. Before planning, selecting or grooming, load octocode-backlog; follow it for claims, handoffs and completion.
{{/if}}

Before/after step callbacks run via step stage start/done and callback {phase,index} with note evidence and version; get T<n> recovers the next prompt, and unfinished callbacks block completion.
