import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agentRuns, closeSharedAgentDb, hasOpenSharedConnection, sessions } from "../../../db/src/api.ts";
import { sharedAgentDb } from "../../src/storage/database.ts";
import { registeredWorkspace, workspaceDb } from "../../src/storage/workspace-database.ts";
import { registerSessionsCommand } from "../../src/octocode/sessions/command.ts";
import { SessionIndex } from "../../src/octocode/sessions/store.ts";
import type { Subcommand, Subcommands } from "../../src/octocode/shared/commands.ts";
import { tmp } from "./helpers.ts";

let saved: { home?: string; db?: string };

beforeEach(() => {
	saved = { home: process.env.OCTOCODE_HOME, db: process.env.OCTOCODE_AGENT_DB };
	process.env.OCTOCODE_HOME = fs.realpathSync(tmp());
	delete process.env.OCTOCODE_AGENT_DB;
});

afterEach(() => {
	closeSharedAgentDb();
	for (const [key, value] of [
		["OCTOCODE_HOME", saved.home],
		["OCTOCODE_AGENT_DB", saved.db],
	] as const) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

/** Runs `/resume all` with no UI and returns the text it prints. */
async function listing(sessionDir: string, cwd: string): Promise<string> {
	let handler: Subcommand["handler"] | undefined;
	const commands = {
		add: (_name: string, command: Subcommand) => (handler = command.handler),
	} as unknown as Subcommands;
	const index = new SessionIndex(sharedAgentDb());
	registerSessionsCommand({} as never, commands, { index: () => index, current: () => "current-id" });
	const printed: string[] = [];
	const stderr = process.stderr.write.bind(process.stderr);
	process.stderr.write = () => true;
	try {
		const ctx = {
			hasUI: false,
			cwd,
			ui: { notify: (text: string) => printed.push(text) },
			sessionManager: {
				getSessionDir: () => sessionDir,
				getSessionId: () => "current-id",
				getSessionFile: () => undefined,
				getSessionName: () => undefined,
				getHeader: () => undefined,
				getEntries: () => [],
			},
		};
		await handler?.("all", ctx as never);
	} finally {
		process.stderr.write = stderr;
	}
	return printed.join("\n");
}

describe("/resume text list", () => {
	it("shows child agents, cost, a gone worktree and keeps branch out of the way of nothing", async () => {
		const root = fs.realpathSync(tmp("octocode-list-"));
		const gone = path.join(root, ".octocode", "agent", "worktrees", "old");
		const sessionDir = path.join(root, "sessions");
		fs.mkdirSync(sessionDir, { recursive: true });
		fs.writeFileSync(
			path.join(sessionDir, "s1.jsonl"),
			[
				{ type: "session", version: 3, id: "s1", timestamp: new Date().toISOString(), cwd: gone },
				{
					type: "message",
					id: "m1",
					parentId: null,
					timestamp: new Date().toISOString(),
					message: { role: "user", content: "do the thing", timestamp: Date.now() },
				},
			]
				.map((line) => JSON.stringify(line))
				.join("\n"),
		);
		const agent = sharedAgentDb();
		const workspace = registeredWorkspace(root, agent);
		agent.db
			.prepare("INSERT INTO sessions (id, workspace_id, cost, branch) VALUES (?, ?, ?, ?)")
			.run("s1", workspace.id, 1.84, "feature-x");
		for (const id of ["general-a", "general-b"])
			agentRuns.begin(agent.db, { workspaceId: workspace.id, agentId: id, parentSessionId: "s1", goal: "g" });

		const text = await listing(sessionDir, root);
		const line = text.split("\n").find((l) => l.includes("do the thing")) ?? "";
		expect(line).toContain("2 agents");
		expect(line).toContain("$1.84");
		expect(line).toContain("worktree old (gone)");
		expect(line).toContain("feature-x");
	});

	it("batches session extras via sessions.byIds and scopes/closes foreign workspace DB handles (DB-H6)", async () => {
		vi.stubEnv("OCTOCODE_TEST_WORKSPACE_FILES", "1");
		try {
			const here = fs.realpathSync(tmp("octocode-here-"));
			const away = fs.realpathSync(tmp("octocode-away-"));
			const current = workspaceDb(here);
			const foreign = workspaceDb(away);
			const foreignFile = foreign.agent.file;
			// Simulate starting fresh with only the current workspace open in this process.
			closeSharedAgentDb();
			const reopenedCurrent = workspaceDb(here);
			expect(hasOpenSharedConnection(reopenedCurrent.agent.file)).toBe(true);
			expect(hasOpenSharedConnection(foreignFile)).toBe(false);

			const agent = sharedAgentDb();
			agent.db
				.prepare("INSERT INTO sessions (id, workspace_id, cost) VALUES ('s-here', ?, 0.5)")
				.run(current.workspace.id);
			agent.db
				.prepare("INSERT INTO sessions (id, workspace_id, cost) VALUES ('s-away', ?, 1.25)")
				.run(foreign.workspace.id);

			const index = new SessionIndex(agent);
			const byIdSpy = vi.spyOn(sessions, "byId");
			const byIdsSpy = vi.spyOn(sessions, "byIds");
			const many = index.getMany(["s-here", "s-away"]);
			expect(many.size).toBe(2);
			expect(byIdSpy).not.toHaveBeenCalled();
			expect(byIdsSpy).toHaveBeenCalledOnce();

			// Single-workspace links/childCounts (`all = false`) never opens foreign workspace files.
			index.links(["s-here"], false, here);
			index.childCounts(["s-here"], false, here);
			expect(hasOpenSharedConnection(foreignFile)).toBe(false);

			// Cross-workspace links/childCounts (`all = true`) closes transient foreign workspace files afterwards,
			// while keeping the already-open current workspace connection open.
			index.links(["s-here", "s-away"], true, here);
			expect(hasOpenSharedConnection(foreignFile)).toBe(false);
			expect(hasOpenSharedConnection(reopenedCurrent.agent.file)).toBe(true);
		} finally {
			vi.unstubAllEnvs();
		}
	});
});
