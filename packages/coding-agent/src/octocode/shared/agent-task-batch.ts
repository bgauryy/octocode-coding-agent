import { isRecord } from "@octocodeai/octocode-contracts/guards";

export const TASKS_FIELD = "tasks";

/** The batch envelope shared by execution and source permission projection. A row overrides its top-level defaults. */
export function agentTaskBatch(input: Record<string, unknown>) {
	const tasks = input[TASKS_FIELD];
	if (!Array.isArray(tasks) || tasks.length === 0 || !tasks.every(isRecord)) return undefined;
	const { [TASKS_FIELD]: _tasks, ...defaults } = input;
	return { tasks, defaults };
}
