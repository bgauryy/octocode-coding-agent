import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeSharedAgentDb } from "../../../db/src/api.ts";
import { registeredWorkspaceAgent } from "../../src/storage/workspace-database.ts";
import { listCandidates, queueCandidates } from "../../src/octocode/memory/file/candidates.ts";
import { parseMemoryFile } from "../../src/octocode/memory/file/format.ts";
import { claimConsolidation } from "../../src/octocode/memory/file/lease.ts";
import type { SmallModel } from "../../src/octocode/memory/file/passes.ts";
import { ensureMemoryDir } from "../../src/octocode/memory/file/paths.ts";
import { registerMemoryReflection } from "../../src/octocode/memory/file/reflect.ts";
import { memorySettings } from "../../src/octocode/memory/file/settings.ts";
import { memoryStore } from "../../src/octocode/memory/store.ts";
import { workspaceMemoryFile } from "../../src/octocode/permission/memory-files.ts";
import { emptyUsage } from "../../src/octocode/shared/util.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

/**
 * A consolidation pass the session's first run started is still waiting on its model call when the session ends: the
 * end cancels it and runs its own pass. Asserted on outcomes: the file, the queued candidates, the lease and what the
 * user was told.
 */

let cwd: string;

beforeEach(() => {
	const root = tmp("mempass-cancel-");
	cwd = path.join(root, "repo");
	fs.mkdirSync(cwd, { recursive: true });
	vi.stubEnv("HOME", path.join(root, "user"));
	vi.stubEnv("OCTOCODE_HOME", path.join(root, "home"));
	vi.stubEnv("OCTOCODE_AGENT_DB", path.join(root, "agent.db"));
	vi.stubEnv("OCTOCODE_LEAN", "");
});
afterEach(() => {
	closeSharedAgentDb();
	vi.unstubAllEnvs();
});

const LESSON = "Use yarn; npm rewrites the lockfile and breaks CI";
const OPS = JSON.stringify({ workspace: [{ op: "add", section: "Decisions", text: LESSON }] });

/**
 * A `small` model whose first file pass hangs until its signal aborts, then answers as the real caller does
 * (`subagents/small-call.ts`); every later file pass gets `OPS`, a database pass `{}`.
 */
function hangingFirstPass() {
	let reached!: () => void;
	const waiting = new Promise<void>((resolve) => (reached = resolve));
	let filePasses = 0;
	const small: SmallModel = {
		label: () => "faux/small",
		call: async (_ctx, request) => {
			if (request.signal.aborted) return { error: "the call was cancelled" };
			const filePass = request.text.includes("## Files");
			if (filePass && filePasses++ === 0) {
				reached();
				await new Promise<void>((resolve) => request.signal.addEventListener("abort", () => resolve(), { once: true }));
				return { error: "the call was cancelled" };
			}
			const text = filePass ? OPS : "{}";
			return { text, model: "faux/small", provider: "faux", modelId: "small", usage: emptyUsage() };
		},
	};
	return { small, waiting, filePasses: () => filePasses };
}

describe("a start pass still running when the session ends", () => {
	it("is cancelled without an error, the end's pass writes its lesson once, and the lease is free", async () => {
		const file = workspaceMemoryFile(cwd);
		ensureMemoryDir(file);
		fs.writeFileSync(file.path, "## Decisions\n\n- Keep the TUI renderer (user 2026-11-18)\n");
		queueCandidates(
			memoryStore(cwd),
			[
				{
					text: "Use yarn: npm rewrites the lockfile and breaks CI",
					kind: "decision",
					origin: "checkpoint",
					evidence: "s0",
				},
			],
			"s0",
		);
		const model = hangingFirstPass();
		const fake = fakeHost({});
		(fake.api.usage as { record: unknown }).record = vi.fn();
		registerMemoryReflection(fake.api, {
			isSubagent: false,
			env: process.env,
			store: (ctx) => memoryStore(ctx.cwd),
			files: { settings: () => memorySettings(undefined), repeats: () => undefined },
			small: model.small,
		});
		const ctx = fakeCtx({ cwd });

		await fake.fire("agent_start", { type: "agent_start" }, ctx);
		await model.waiting;
		await fake.fire("session_shutdown", { reason: "quit" }, ctx);

		expect(model.filePasses()).toBe(2);
		const lines = parseMemoryFile(fs.readFileSync(file.path, "utf8")).lines.map((line) => line.text);
		expect(lines.filter((text) => text === LESSON)).toHaveLength(1);
		expect(lines).toContain("Keep the TUI renderer");
		expect(ctx.ui.notes.filter((note) => note.type === "error")).toEqual([]);
		// The end's pass saw the candidate and settled it; its finished pass is the day's.
		expect(listCandidates(memoryStore(cwd))).toEqual([]);
		const store = memoryStore(cwd);
		const agentDb = registeredWorkspaceAgent(store.workspaceId!);
		expect(claimConsolidation(agentDb, store.workspaceId!, file)).toEqual({ ok: false, why: "done today" });
		const forced = claimConsolidation(agentDb, store.workspaceId!, file, Date.now(), true);
		expect(forced.ok).toBe(true);
		if (forced.ok) forced.release(false);
	});
});
