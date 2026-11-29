Read when checking behavior, reviewing a contract or profiling a custom skill/server.

# Verification and profiling

For a read-only review, derive criteria from the request and inspect within existing authorization; report missing evidence without demanding a change proposal. For implementation or execution beyond that scope, include the representative workload and acceptance criteria in the proposal. Use isolated fixtures and approved operations; preserve the previous version and compare the same inputs, environment and permissions. Keep errors and incomplete runs visible.

| Check                        | Evidence                                                                                                                                                                                    |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Skill selection and workflow | Normal request, implicit recurring need, adjacent request, one-off request and missing prerequisite; record route and result. Structural validation alone does not prove activation.        |
| MCP contract                 | Initialization, tools/list, valid and invalid calls, structured output, bounded errors, empty/large input and namespaced collisions.                                                        |
| Effects and lifecycle        | Declined/pending approval causes no mutation; untrusted/disabled resources cannot run; cancellation, timeout, concurrent calls, restart and removal leave no orphan processes or listeners. |
| Discovery                    | Create/update/remove then refresh; verify the loaded path, source hash, description, visibility and new-session behavior; preserve existing child snapshots.                                |
| Context cost                 | Bytes or tokenizer-counted tokens for server instructions, descriptions, schemas, skill listing, activated body and returned content, measured separately.                                  |
| Execution cost               | Cold startup, first call, warm p50/p95 latency, throughput, CPU, RSS/heap, event-loop delay, bytes read/written and output size. State sample count and workload.                           |
| Benefit                      | Compare successful task completion, calls, retries, user corrections and time saved with the previous workflow; include maintenance cost.                                                   |

Profile only the approved server/workload. Use octocode-debugging when installed for CPU, memory and event-loop captures; avoid profiling unrelated processes or logging credentials. Separate cold and warm runs, successful and failed calls, and model time from server execution. Name a suspected bottleneck before optimizing, change its owner, then rerun the same workload.

For prompt or tool-description changes in the Octocode repository, run the existing prompt generator and inspect `.octocode/agent/tmp/agent-prompts/`. Check that routing is visible to the intended agent and that unrelated child context did not grow. Preserve prompt budgets; explain a measured increase required by a new capability rather than relaxing a test to hide it.

Return measurements with units, acceptance results, failures and unchecked scope. Label estimates and unrun host trials. Do not claim speed, cache or quality improvements from word counts or a single successful tool call.

For an assignment, show the agent's resolved view (`octocode configuration get agent:<id>`): the server and skill appear for the intended agent and not for others, and no child receives a skill body it was not assigned.
