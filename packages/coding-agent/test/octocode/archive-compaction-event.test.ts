import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { agentEvents, closeSharedAgentDb } from "../../../db/src/api.ts";
import type { CompactionEntry } from "../../src/core/session-manager.ts";
import { saveCompaction } from "../../src/octocode/archive/summaries.ts";
import { setCurrentSession } from "../../src/octocode/shared/home.ts";
import { sharedAgentDb } from "../../src/storage/database.ts";
import { workspaceDb } from "../../src/storage/workspace-database.ts";

let root: string;
beforeEach(() => {
	root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "archive-compaction-event-")));
	vi.stubEnv("OCTOCODE_HOME", path.join(root, "home"));
	vi.stubEnv("OCTOCODE_AGENT_DB", path.join(root, "agent.db"));
	setCurrentSession("session-a", root);
});
afterEach(() => {
	setCurrentSession(undefined);
	closeSharedAgentDb();
	vi.unstubAllEnvs();
	fs.rmSync(root, { recursive: true, force: true });
});

it("carries the compaction's tokens, trigger and duration on its agent_events row", () => {
	const entry: CompactionEntry = {
		id: "compact-1",
		type: "compaction",
		parentId: null,
		timestamp: "2025-01-01T00:00:30.000Z",
		summary: "Keep the decision",
		firstKeptEntryId: "kept",
		tokensBefore: 200_000,
		details: {
			trigger: "agent",
			startedAt: "2025-01-01T00:00:05.000Z",
			estimatedTokensAfter: 60_000,
			limit: 271_000,
			thresholdTokens: 240_000,
			contextUsageTokens: 200_000,
		},
	};
	saveCompaction(sharedAgentDb(), root, "session-a", entry);
	const bound = workspaceDb(root);
	const [row] = agentEvents.list(bound.agent.db, bound.workspace.id).filter((event) => event.type === "compaction");
	expect(row.data).toMatchObject({
		trigger: "agent",
		tokensBefore: 200_000,
		estimatedTokensAfter: 60_000,
		limit: 271_000,
		thresholdTokens: 240_000,
		contextUsageTokens: 200_000,
		ms: 25_000,
	});
});

it("leaves the measures out of a row for an entry that recorded none", () => {
	saveCompaction(sharedAgentDb(), root, "session-a", {
		id: "old",
		type: "compaction",
		parentId: null,
		timestamp: "2025-01-01T00:00:30.000Z",
		summary: "Old",
		firstKeptEntryId: "kept",
		tokensBefore: 10,
	});
	const bound = workspaceDb(root);
	const [row] = agentEvents.list(bound.agent.db, bound.workspace.id).filter((event) => event.type === "compaction");
	expect(row.data).toMatchObject({ tokensBefore: 10 });
	expect(row.data).not.toHaveProperty("ms");
	expect(row.data).not.toHaveProperty("trigger");
});
