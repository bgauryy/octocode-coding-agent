import { DEFAULT_FACTS, type Facts } from "./types.ts";

export const facts = (overrides: Partial<Facts>): Facts => ({ ...DEFAULT_FACTS, ...overrides });

export const SCRATCH = "/work/repo/.octocode/agent/temp/agents/rev-1";
export const MAIN = "/work/main";
/** A read-only child (`readOnly: true` profile) in the shared tree. */
export const READ_ONLY = facts({ subagent: true, readOnly: true, scratch: SCRATCH });
/** A subagent in the shared checkout. */
export const SHARED = facts({ subagent: true, scratch: SCRATCH });
/** An isolated child: its own worktree, the parent's main tree off limits. */
export const ISOLATED = facts({
	subagent: true,
	mainTree: MAIN,
	cwd: "/work/wt",
	scratch: `${MAIN}/.octocode/agent/temp/agents/impl-1`,
});
export const MAIN_FULL = facts({});
export const MAIN_WORKSPACE = facts({ mode: "workspace" });
export const MAIN_MANUAL = facts({ mode: "manual" });
export const PLANNING = facts({ planning: true });
