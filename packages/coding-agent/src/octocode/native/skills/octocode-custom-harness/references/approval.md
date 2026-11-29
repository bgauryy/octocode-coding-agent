Read before proposing any custom capability change.

# Approval and scope

Keep the proposal proportionate to the task. A short paragraph can settle a small change; use a plan or RFC when interfaces, lifecycle or several consumers change. Prepare the design and proposed edits before asking, without writing the capability or running a scaffolder.

| Explain       | Include                                                                                                                                                            |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Context       | Concrete repeated work, affected repository/workspace and evidence from calls, failures or user requests.                                                          |
| Goal          | Observable result and who will use it, including future agents.                                                                                                    |
| Reason        | What currently costs time, tokens or reliability.                                                                                                                  |
| Justification | Why reuse or a smaller script is insufficient; expected benefit versus build, discovery and maintenance costs. Label estimates.                                    |
| Scope         | Create, update, activate, disable or remove; exact names and paths; workspace or global; consumers and compatibility.                                              |
| Effects       | Files/configuration touched, dependencies/downloads, test execution, network, credentials and filesystem access; whether registration and activation are included. |
| Acceptance    | Representative task, failure/cancellation checks, baseline, success criterion and rollback.                                                                        |

Ask for approval of the concrete proposal. Offer a smaller scope when it solves the need. An approval can cover multiple explicitly listed steps, including isolated validation; do not interrupt again for each covered command. Creation approval alone does not authorize enabling a server, broadening its access, approving its security review, installing a companion skill or deleting an older capability.

Record the approved scope in the plan or task record already in use. A change of global/workspace scope, tool contract, permissions, dependencies or deletion target needs another decision unless already covered. Do not infer approval from elapsed time or use a child agent to obtain broader authority.

For updates, disabling or removal, inspect callers, companion skills, configured tool names and active work. Show the compatibility impact and recovery path before asking. Disable and observe before permanent deletion when practical and approved; retain user-owned data and unrelated configuration. Explain when removal exposes a lower-precedence skill of the same name.

If the user declines, leave the capability and configuration unchanged and continue the original task with existing tools where possible. For a headless run without a recorded grant, return the proposal to the coordinator or user without mutating resources.
