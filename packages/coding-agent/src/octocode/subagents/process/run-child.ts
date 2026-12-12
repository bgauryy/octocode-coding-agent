import { getCliInvocation } from "../../../config.ts";
import { prepareTree } from "../../../utils/process-tree.ts";
import { requestBudgetHistory } from "../budget-history.ts";
import { prepareChildHandoff } from "./child-handoff.ts";
import { prepareChildResourceFilesAsync } from "./handoff-files.ts";
import type { SubagentOutcome } from "./outcome.ts";
import type { ChildRun } from "./run-phase.ts";
import { superviseChild } from "./supervise.ts";

/**
 * Runs one RPC child to its report; cancellation settles it before closing stdin and stopping its process tree.
 * The child boots at once; its task waits for `ready` (`stagger.ts`). The files the child reads at start (its role
 * prompt, resources, the nonce) are written here and removed when the run ends; `superviseChild` runs the process.
 */
export async function runChild(run: ChildRun): Promise<SubagentOutcome> {
	const { profile, identity, signal } = run;
	if (signal?.aborted) throw new Error("Subagent cancelled");
	const history = await requestBudgetHistory(run.args, profile, identity, signal);
	if (history.exhausted) return history.exhausted;
	const { command, prefix } = getCliInvocation();
	// Windows: the helper that owns the child's job runs before the child, so no grandchild escapes the job.
	await prepareTree();
	if (signal?.aborted) throw new Error("Subagent cancelled");
	const handoff = await prepareChildHandoff(run, await prepareChildResourceFilesAsync(identity));
	try {
		return await superviseChild(run, { command, prefix, history, ...handoff });
	} finally {
		await handoff.release();
	}
}
