/**
 * Whether a skill may reach a subagent by any route: its `skill` tool listing, a task naming it, or a role inlining it.
 * Coordinator skills (`metadata.audience: coordinator`) need tools only the user's session holds; skills marked
 * `disable-model-invocation` are started by the user alone.
 */
export function subagentMayUse(skill: { audience?: "coordinator"; disableModelInvocation?: boolean }): boolean {
	return skill.audience !== "coordinator" && !skill.disableModelInvocation;
}
