import type { AgentRoute } from "@octocodeai/octocode-contracts/config";
import { num, type Row } from "../rows.ts";
import { parseRoute } from "./agent-run-route.ts";

/**
 * The audit of one run of an agent (`agent_runs`): who it was, where it worked, what it was for, how it
 * ended and what it cost. The parent writes the start (`begin`) and the outcome (`finish`); the agent's own join links
 * its registration (`opened`), and whoever retires its `agents` row writes the end (`ended`), the parent's `finish`
 * only when no row is left to retire. One open run (no `endedAt`) exists per agent name: a new one closes the old.
 */
export interface AgentRun {
	runId: string;
	/** The `create` event's registration id; absent until the agent joined (a run that never started has none). */
	registrationId: string | undefined;
	workspaceId: string;
	agentId: string;
	kind: "main" | "child";
	parentAgentId: string | undefined;
	parentSessionId: string | undefined;
	sessionId: string | undefined;
	startedBy: string | undefined;
	profile: string | undefined;
	model: string | undefined;
	route: AgentRoute | undefined;
	goal: string | undefined;
	backlog: { workspaceId: string; seq: number } | undefined;
	cwd: string | undefined;
	branch: string | undefined;
	processTitle: string | undefined;
	pid: number | undefined;
	startedAt: number;
	endedAt: number | undefined;
	endReason: string | undefined;
	endDetail: string | undefined;
	toolCalls: number;
	input: number;
	cacheRead: number;
	cacheWrite: number;
	output: number;
	cost: number;
	unpriced: boolean;
	outcome: string | undefined;
	outcomeSource: string | undefined;
	reportPath: string | undefined;
	/** The files the agent changed during the run: the count and the first `FILES_LISTED` paths. */
	filesChanged: { count: number; paths: string[] } | undefined;
	/** Set when the run is open and its usage figures are the agent's live counters (`agents`), not yet its final ones. */
	live?: true;
}

const text = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const number = (value: unknown): number | undefined => (typeof value === "number" ? value : undefined);

function filesOf(value: unknown): AgentRun["filesChanged"] {
	if (typeof value !== "string") return undefined;
	try {
		const parsed = JSON.parse(value) as { count?: unknown; paths?: unknown };
		return typeof parsed.count === "number" && Array.isArray(parsed.paths)
			? { count: parsed.count, paths: parsed.paths.filter((path): path is string => typeof path === "string") }
			: undefined;
	} catch {
		return undefined;
	}
}

/** A stored row as the run it records. */
export function decode(row: Row): AgentRun {
	const backlogSeq = number(row.backlog_seq);
	return {
		runId: String(row.run_id),
		registrationId: text(row.registration_id),
		workspaceId: String(row.workspace_id),
		agentId: String(row.agent_id),
		kind: row.kind === "main" ? "main" : "child",
		parentAgentId: text(row.parent_agent_id),
		parentSessionId: text(row.parent_session_id),
		sessionId: text(row.session_id),
		startedBy: text(row.started_by),
		profile: text(row.profile),
		model: text(row.model),
		route: parseRoute(row.route),
		goal: text(row.goal),
		backlog:
			backlogSeq !== undefined && typeof row.backlog_workspace === "string"
				? { workspaceId: row.backlog_workspace, seq: backlogSeq }
				: undefined,
		cwd: text(row.cwd),
		branch: text(row.branch),
		processTitle: text(row.process_title),
		pid: number(row.pid),
		startedAt: num(row.started_at),
		endedAt: number(row.ended_at),
		endReason: text(row.end_reason),
		endDetail: text(row.end_detail),
		toolCalls: num(row.tool_calls),
		input: num(row.input),
		cacheRead: num(row.cache_read),
		cacheWrite: num(row.cache_write),
		output: num(row.output),
		cost: num(row.cost),
		unpriced: row.unpriced === 1,
		outcome: text(row.outcome),
		outcomeSource: text(row.outcome_source),
		reportPath: text(row.report_path),
		filesChanged: filesOf(row.files_changed),
	};
}

/**
 * Runs (`r`) with an open run's usage read from its agent's live counters: `ended` copies them only when the row
 * retires, so a running child would otherwise show nothing spent. Decode its rows with `decodeLive`.
 */
export const LIVE_RUNS = `SELECT r.*, a.input AS live_input, a.cache_read AS live_cache_read, a.cache_write AS live_cache_write,
	a.output AS live_output, a.cost AS live_cost, a.unpriced AS live_unpriced, a.tool_calls AS live_tool_calls
	FROM agent_runs r LEFT JOIN agents a ON r.ended_at IS NULL AND a.id = r.agent_id AND a.registration_id = r.registration_id`;

/** A `LIVE_RUNS` row as its run, with the live counters when the run is open and its agent is registered. */
export function decodeLive(row: Row): AgentRun {
	const run = decode(row);
	if (typeof row.live_cost !== "number") return run;
	return {
		...run,
		input: num(row.live_input),
		cacheRead: num(row.live_cache_read),
		cacheWrite: num(row.live_cache_write),
		output: num(row.live_output),
		cost: num(row.live_cost),
		unpriced: num(row.live_unpriced) > 0,
		toolCalls: num(row.live_tool_calls),
		live: true,
	};
}
