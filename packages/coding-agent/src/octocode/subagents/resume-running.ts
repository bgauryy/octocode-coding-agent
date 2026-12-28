import type { AgentToolResult } from "@octocodeai/octocode-agent-core";
import { textResult } from "../shared/util.ts";
import type { AgentRuns } from "./claim.ts";
import type { RunDetails } from "./run-types.ts";
import { startHeld } from "./spawn-chain.ts";
import type { TaskParams } from "./task-fields.ts";

/** Whether the call only adds a task: anything else it sets needs a new run. */
function onlyAddsTask(params: TaskParams): params is TaskParams & { task: string } {
	return (
		typeof params.task === "string" &&
		params.task.trim().length > 0 &&
		!params.isolate &&
		!params.context &&
		!params.runner &&
		!params.profile &&
		!params.model &&
		!params.item &&
		!params.paths?.length &&
		!params.after?.length &&
		!params.mcp?.length &&
		!params.skills?.length &&
		!params.apps?.length &&
		!params.hooks &&
		params.maxRequests === undefined &&
		params.resultSchema === undefined
	);
}

/**
 * A `resume` of a child that has not ended: a queued one starts now, and a running one gets the task as a message. The
 * call's result, or undefined when the child needs a new run.
 */
export async function resumeUnfinished(
	runs: AgentRuns,
	params: TaskParams,
	signal: AbortSignal,
): Promise<AgentToolResult<RunDetails> | undefined> {
	const id = params.resume;
	if (!id) return undefined;
	const started = startHeld(runs, id);
	if (started) return started;
	if (!runs.background.has(id) || !onlyAddsTask(params)) return undefined;
	const sent = await runs.team.send(id, params.task, { replyRequired: true, signal });
	if ("error" in sent) return undefined;
	runs.reports.supersede(id);
	return textResult(
		`${id} is already running in the background; sent your follow-up as message #${sent.id}. Its report arrives as a message.`,
	);
}
