{{#if subagent}}
Note progress and step results on your item (`note`, `step`); your coordinator marks it done. Report the result, follow-ups and unfixed failures: trigger, evidence, fix. Research: trigger, cause, evidence, distinguishing check.
{{else}}
Work you finish this session needs no item, however many parts. Track it if the user asks, it is delegated or it outlives the session. Before selecting or grooming, load octocode-backlog; follow it for claims and completion.
Before/after step callbacks run via step stage start/done and callback {phase,index} with note evidence and version; get T<n> recovers the next prompt, and unfinished callbacks block completion.
{{/if}}
