export { AGENT_ID_ENV, AGENT_ROLE_ENV, PARENT_ID_ENV, PARENT_PID_ENV } from "@octocodeai/octocode-common/env";
/** Set in a subagent: its goal, at most five words (`identity.ts`). Stored in the `task` column. */
export const AGENT_GOAL_ENV = "OCTOCODE_AGENT_GOAL";
/** Set in a foreground subagent: its parent is blocked in the `agent` call and reads its messages only with its report. */
export const PARENT_WAITS_ENV = "OCTOCODE_PARENT_WAITS";
/** Set in a foreground subagent that cannot hand over to the background (`holdTurn` or nested): its parent cannot reply until its report settles. */
export const PARENT_BLOCKED_ENV = "OCTOCODE_PARENT_BLOCKED";
/** Set in a subagent whose parent reserved paths for it: a JSON array of them as given (a task's `paths`), so a lock beyond them is reported to the parent. */
export const RESERVED_PATHS_ENV = "OCTOCODE_RESERVED_PATHS";
/** Set in a subagent whose parent reserved paths for it (`ChildLeases`): when its run settles the parent keeps them until the run ends. */
export const PARENT_HOLDS_LEASES_ENV = "OCTOCODE_PARENT_HOLDS_LEASES";
