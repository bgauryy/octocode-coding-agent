import type { ChildRun } from "../process/run-phase.ts";

/**
 * Why a run host cannot serve `run`, or undefined when it can: the router asks this before it hands a run to an
 * engine that hosts its runs, so a run never takes a pool slot and then runs as a process.
 */
export function runHostRefusal(run: Pick<ChildRun, "host" | "identity">): string | undefined {
	if (run.identity.relay === true && !run.host)
		return `Subagent ${run.identity.id} relays its dialogs but its run has no parent session.`;
	return undefined;
}
