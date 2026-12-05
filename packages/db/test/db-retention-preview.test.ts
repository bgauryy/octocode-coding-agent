import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	agentRuns,
	archiveHistory,
	commands,
	openDatabase,
	previewHistory,
	timers,
	workspaces,
	type AgentDb,
} from "../src/api.ts";
import { tmp } from "./helpers.ts";

let agent: AgentDb;
beforeEach(() => {
	const dir = tmp();
	agent = openDatabase({
		file: path.join(dir, "agent.db"),
		mirrorFile: path.join(dir, "transcripts.db"),
		archiveDir: path.join(dir, "archive"),
		privateParent: false,
	});
	workspaces.register(agent.db, { id: "ws", name: "test", root: "/test", binding: "1:1" });
});
afterEach(() => agent.close());

const DAY = 24 * 3600 * 1000;
const NOW = Date.UTC(2026, 1, 1);

function seed(): void {
	const receipt = (id: string, at: number) =>
		commands.insertAccepted(agent.db, { id, session: "s", repo: "ws", action: "prompt", input: "{}" }, at, "queued");
	receipt("past-keep", NOW - 31 * DAY);
	receipt("archivable", NOW - 20 * DAY);
	receipt("recent", NOW - DAY);
	timers.insert(agent.db, { workspaceId: "ws", sessionId: "s", note: "wake", kind: "once", dueAt: 5, at: 1 });
	agentRuns.begin(agent.db, { workspaceId: "ws", agentId: "orphan" }, 1);
}
const count = (table: string) =>
	Number((agent.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);

describe("retention dry run", () => {
	it("reports per table what a pass would delete, deletes nothing, and matches the real pass", () => {
		seed();
		const before = { commands: count("workspace_commands"), timers: count("timers"), runs: count("agent_runs") };
		const preview = previewHistory(agent, NOW);
		expect(preview.tables).toMatchObject({ workspace_commands: 2, timers: 1, agent_runs: 1 });
		expect(preview.archived).toBe(1);
		expect({ commands: count("workspace_commands"), timers: count("timers"), runs: count("agent_runs") }).toEqual(
			before,
		);
		const real = archiveHistory(agent, NOW);
		const total = Object.values(preview.tables).reduce((sum, n) => sum + n, 0);
		expect(real).toMatchObject({ archived: preview.archived, deleted: total });
	});

	it("writes no archive file", () => {
		seed();
		previewHistory(agent, NOW);
		expect(archiveFiles()).toEqual([]);
	});
});

const archiveFiles = () => (fs.existsSync(agent.archiveDir) ? fs.readdirSync(agent.archiveDir) : []);
