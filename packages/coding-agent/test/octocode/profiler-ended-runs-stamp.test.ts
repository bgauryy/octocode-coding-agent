import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentRuns, openDatabase, sessions, workspaces, type AgentDb } from "../../../db/src/api.ts";
import { endedRuns } from "../../src/octocode/profiler/runs.ts";

describe("endedRuns composite stamp", () => {
	let root: string;
	let workspaceDb: AgentDb;
	let machineDb: AgentDb;

	beforeEach(() => {
		root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "profiler-ended-runs-stamp-")));
		workspaceDb = openDatabase({
			file: path.join(root, "workspace.db"),
			mirrorFile: path.join(root, "workspace-mirror.db"),
			archiveDir: path.join(root, "workspace-archive"),
			privateParent: false,
		});
		machineDb = openDatabase({
			file: path.join(root, "machine.db"),
			mirrorFile: path.join(root, "machine-mirror.db"),
			archiveDir: path.join(root, "machine-archive"),
			privateParent: false,
		});
	});

	afterEach(() => {
		workspaceDb.close();
		machineDb.close();
		fs.rmSync(root, { recursive: true, force: true });
	});

	it("invalidates cached session catalog files when machine DB updates without workspace DB writes", async () => {
		const workspaceId = "/w/repo/.git";
		workspaces.register(workspaceDb.db, { id: workspaceId, name: "repo", root: "/w/repo", binding: "b1" });
		agentRuns.opened(workspaceDb.db, {
			id: "coord",
			registration_id: "reg-coord",
			workspace_id: workspaceId,
			lifecycle_session_id: "sess-root",
			role: "main",
		});
		agentRuns.begin(workspaceDb.db, {
			workspaceId,
			agentId: "worker-1",
			parentSessionId: "sess-root",
			parentAgentId: "coord",
			profile: "implementer",
		});
		agentRuns.opened(workspaceDb.db, {
			id: "worker-1",
			registration_id: "reg-worker-1",
			workspace_id: workspaceId,
			parent_id: "coord",
			lifecycle_session_id: "sess-child",
			role: "implementer",
		});
		agentRuns.finish(workspaceDb.db, "worker-1", { endReason: "completed", outcome: "done" });

		const ended = endedRuns(
			() => workspaceDb,
			"sess-root",
			() => machineDb,
		);

		expect(ended.members(new Set()).map((m) => m.id)).toEqual(["worker-1"]);
		// First lookup populates the cached catalogFiles map while machineDb has no row for sess-child.
		expect(ended.transcript("worker-1")).toBeUndefined();

		const transcript1 = path.join(root, "worker-1-a.jsonl");
		fs.writeFileSync(transcript1, "{}\n");

		// Write only to machineDb; workspaceDb is untouched.
		sessions.saveCatalog(machineDb.db, "sess-child", {
			title: "worker-1",
			titleSource: "user",
			cwd: root,
			file: transcript1,
			parentFile: null,
			createdAt: 1_000,
			lastActive: 1_000,
			messageCount: 1,
			firstPrompt: "run",
			fileMtime: 1_000,
		});
		await Promise.resolve();

		expect(ended.transcript("worker-1")).toBe(transcript1);

		const transcript2 = path.join(root, "worker-1-b.jsonl");
		fs.writeFileSync(transcript2, "{}\n");

		// Updating the existing catalog row in machineDb must also invalidate the cache immediately.
		sessions.saveCatalog(machineDb.db, "sess-child", {
			title: "worker-1",
			titleSource: "user",
			cwd: root,
			file: transcript2,
			parentFile: null,
			createdAt: 1_000,
			lastActive: 2_000,
			messageCount: 2,
			firstPrompt: "run",
			fileMtime: 2_000,
		});
		await Promise.resolve();

		expect(ended.transcript("worker-1")).toBe(transcript2);
	});
});
