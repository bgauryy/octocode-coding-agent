import { AGENT_RESULT_TYPE } from "./messages.ts";
import { isRecord } from "@octocodeai/octocode-contracts/guards";

export const TASKS_FIELD = "tasks";

/** The batch envelope shared by execution and source permission projection. A row overrides its top-level defaults. */
export function agentTaskBatch(input: Record<string, unknown>) {
	const tasks = input[TASKS_FIELD];
	if (!Array.isArray(tasks) || tasks.length === 0 || !tasks.every(isRecord)) return undefined;
	const { [TASKS_FIELD]: _tasks, ...defaults } = input;
	return { tasks, defaults };
}

/** Child states on a dispatch receipt. A handed-off run has no final outcome yet. */
export function agentReceiptState(details: unknown, isError = false): string | undefined {
	if (isRecord(details)) {
		const { status, outcome } = details;
		if (outcome === "failed" || outcome === "partial" || outcome === "blocked") return outcome;
		if (status === "failed" || status === "stopped") return status;
		if (isError) return "error";
		if (outcome === "done") return "done";
		if (status === "background" || status === "waiting" || status === "running" || status === "done") return status;
	}
	return isError ? "error" : undefined;
}

/** Only rows that actually dispatched a child carry its identity. */
export function dispatchedChild(row: unknown) {
	return isRecord(row) && row.ok === true && isRecord(row.details) ? row.details : undefined;
}

/** A receipt or report may represent several children. Never attribute the digest itself as an agent. */
export function* childRunDetails(message: Record<string, unknown>): Generator<Record<string, unknown>> {
	const details = message.details;
	if (!isRecord(details)) return;
	if (message.role === "toolResult" && message.toolName === "agent") {
		if (Array.isArray(details.batch)) {
			for (const row of details.batch) {
				const child = dispatchedChild(row);
				if (child) yield child;
			}
		} else if (typeof details.profile === "string") yield details;
	} else if (message.role === "custom" && message.customType === AGENT_RESULT_TYPE) {
		if (Array.isArray(details.waveReports)) {
			for (const row of details.waveReports) if (isRecord(row) && isRecord(row.details)) yield row.details;
		} else yield details;
	}
}
