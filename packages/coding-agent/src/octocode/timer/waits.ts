import { timers } from "../../../../db/src/api.ts";
import { workspaceDb } from "../../storage/workspace-database.ts";
import { decodeCondition } from "./conditions/index.ts";

/** What a session's active `notify` waits watch for: the agents of its `landed` waits and the paths of its `landed` and `unlocked` waits. */
export interface ActiveWaits {
	agents: string[];
	paths: string[];
}

const WAIT_KINDS = new Set(["landed", "unlocked"]);

/** The agents and paths the session's active `landed` and `unlocked` waits name, read from the workspace's timers. */
export function activeWaits(cwd: string, session: string, env: NodeJS.ProcessEnv = process.env): ActiveWaits {
	const agents: string[] = [];
	const paths: string[] = [];
	for (const row of timers.activeUntil(workspaceDb(cwd, env).agent.db, session)) {
		if (!row.condition_kind || !row.condition || !WAIT_KINDS.has(row.condition_kind)) continue;
		const condition = decodeCondition(row.condition_kind, row.condition);
		if (condition?.kind === "unlocked") paths.push(condition.path);
		if (condition?.kind === "landed") {
			if (condition.path) paths.push(condition.path);
			if (condition.agent) agents.push(condition.agent);
		}
	}
	return { agents, paths };
}
