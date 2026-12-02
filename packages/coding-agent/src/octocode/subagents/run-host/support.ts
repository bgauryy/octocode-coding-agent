import { getAgentDir } from "../../../config.ts";
import { SettingsManager } from "../../../core/settings-manager.ts";
import type { ChildRun } from "../process/run-phase.ts";

/**
 * The command sandbox is one object per process (`utils/command-sandbox.ts`, `permission/sandbox/opt-in.ts`): each
 * session's start replaces it with a sandbox that follows that session's permission mode and asks through its UI, so a
 * child would swap the parent's (and its siblings') sandbox for its own. Until it is per session, a child that runs
 * with the sandbox on is a process child's. Undefined when the sandbox is off.
 */
export function processWideSandboxRefusal(): string | undefined {
	const agentDir = getAgentDir();
	const mode = SettingsManager.create(agentDir, agentDir, { projectTrusted: false }).getSandboxMode();
	return mode === "off"
		? undefined
		: `The command sandbox is on (sandbox.mode=${mode}) and is shared by every session of a process: a subagent runs in its own process.`;
}

/**
 * Why a run host cannot serve `run`, or undefined when it can: the router asks this before it hands a run to an
 * engine that hosts its runs, so a run never takes a pool slot and then runs as a process.
 */
export function runHostRefusal(run: Pick<ChildRun, "host" | "identity">): string | undefined {
	if (run.identity.relay === true && !run.host)
		return `Subagent ${run.identity.id} relays its dialogs but its run has no parent session.`;
	return processWideSandboxRefusal();
}
