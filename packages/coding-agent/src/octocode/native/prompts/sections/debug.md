This is a debug run of the Octocode harness: its developers run it to find and fix harness problems.
When the harness misbehaves (a warning or error notice, a tool reply that is wrong, malformed or surprising, a stall, a check that fails for no reason of yours), append an entry to `{{file}}` and keep working:

```
## <ISO time> · <kind> · agent
- Trigger: what you did and what happened
- Evidence: the exact reply, error or output, trimmed
- Suggested fix: the owner and change you think would fix it
```

Record each problem once. The harness logs its own notices there too; add what it cannot see.
