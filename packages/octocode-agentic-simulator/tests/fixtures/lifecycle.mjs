import assert from "node:assert/strict";
import { inspectLifecycle } from "../../../octocode-agentic-testkit/src/lifecycle.ts";

export const lifecycle = {
	start: "agent_start",
	end: "agent_end",
	activeEvents: [
		"turn_start",
		"turn_end",
		"message_start",
		"message_update",
		"message_end",
		"tool_execution_start",
		"tool_execution_update",
		"tool_execution_end",
	],
};

export function assertCompletedRuns(events, count) {
	assert.deepEqual(inspectLifecycle(events, lifecycle), { starts: count, completed: count, violations: [] });
}
