#!/usr/bin/env node
// Prints, per profile, how many stored sessions called each tool (a read-only scan of the transcript mirror and the
// run table; no model call). Run: node --import ./scripts/source-resolver.ts scripts/tool-exposure-report.ts [minSessions]

import { PROMOTE_MIN_DECLARED } from "@octocodeai/octocode-common/usage-counts";
import { profileReports, type ReportSession } from "@octocodeai/octocode-common/usage-report";
import { agentRunProfiles, transcripts } from "../../db/src/api.ts";
import { readdirSync } from "node:fs";
import path from "node:path";
import { openAgentDb, openWorkspaceFile } from "../src/storage/database.ts";

const minSessions = Number(process.argv[2] ?? PROMOTE_MIN_DECLARED);
const agent = openAgentDb();
try {
	// Runs live in the machine file or, when workspace files are on, in one file per workspace beside it.
	const profiles = agentRunProfiles.sessionProfiles(agent.db);
	const dir = agent.workspaceDir ?? path.join(path.dirname(agent.file), "workspaces");
	for (const name of readdirSync(dir).filter((file) => file.endsWith(".db"))) {
		const workspace = openWorkspaceFile(name.slice(0, -3));
		try {
			for (const [session, profile] of agentRunProfiles.sessionProfiles(workspace.db)) profiles.set(session, profile);
		} finally {
			workspace.close();
		}
	}
	const called = new Map<string, Set<string>>();
	for (const { sessionId } of transcripts.headers(agent.mirror.db)) called.set(sessionId, new Set());
	for (const { sessionId, data } of transcripts.scan(agent.mirror.db, ["message"])) {
		const content = (JSON.parse(data) as { message?: { role?: string; content?: unknown } }).message;
		if (content?.role !== "assistant" || !Array.isArray(content.content)) continue;
		for (const block of content.content as Array<{ type?: string; name?: string }>)
			if (block.type === "toolCall" && block.name) called.get(sessionId)?.add(block.name);
	}
	const sessions: ReportSession[] = [...called].map(([id, tools]) => ({
		profile: profiles.get(id) ?? "main",
		called: [...tools],
	}));
	for (const report of profileReports(sessions, minSessions)) {
		console.log(
			`\n${report.profile}: ${report.sessions} sessions${report.ownVerdict ? "" : ` (< ${minSessions}: subagent counts answer)`}`,
		);
		for (const { tool, sessions: n, rate } of report.tools)
			console.log(`  ${tool.padEnd(40)} ${String(n).padStart(5)}  ${(rate * 100).toFixed(1)}%`);
	}
} finally {
	agent.close();
}
