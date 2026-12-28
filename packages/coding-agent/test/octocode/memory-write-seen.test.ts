import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeSharedAgentDb } from "../../../db/src/api.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { registerMemory } from "../../src/octocode/memory/register.ts";
import { memoryStore } from "../../src/octocode/memory/store.ts";
import { Subcommands } from "../../src/octocode/shared/commands.ts";
import { fakeCtx, fakeHost, fakePermission } from "./fake-host.ts";
import { addItem } from "./memory-claim-helpers.ts";

let root: string;
let cwd: string;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "octo-memory-write-seen-"));
	cwd = path.join(root, "repo");
	fs.mkdirSync(cwd);
	vi.stubEnv("OCTOCODE_HOME", path.join(root, "home"));
	vi.stubEnv("OCTOCODE_AGENT_DB", "");
});

afterEach(() => {
	closeSharedAgentDb();
	vi.unstubAllEnvs();
	fs.rmSync(root, { recursive: true, force: true });
});

const TITLE = "Staging migrations only";

/**
 * The memory feature on a real in-memory session; `tool` runs the `memory` tool and records its result as the agent loop
 * does. Without the MEMORY.md files, so recall alone decides what is sent (a saved line in the prompt's file section is
 * left out of recall: memory-file-session.test.ts).
 */
function harness() {
	const session = SessionManager.inMemory(cwd);
	const fake = fakeHost({ memory: { file: false } });
	registerMemory(fake.api, {
		commands: new Subcommands(),
		isSubagent: false,
		permission: fakePermission("workspace", { api: fake.api }),
	});
	const ctx = (selects: string[] = []) =>
		Object.assign(fakeCtx({ cwd, hasUI: true, ui: { selects, inputs: [] } }), {
			isProjectTrusted: () => true,
			sessionManager: session,
		});
	let call = 0;
	const tool = async (params: Record<string, unknown>, selects: string[] = []) => {
		const toolCallId = `call-${++call}`;
		const result = await fake.tools.get("memory").execute(toolCallId, params, undefined, undefined, ctx(selects));
		session.appendMessage({
			role: "toolResult",
			toolCallId,
			toolName: "memory",
			content: result.content,
			details: result.details,
			isError: false,
			timestamp: Date.now(),
		} as never);
		return result as { content: Array<{ text: string }>; details: unknown };
	};
	/** Claims an item with `goal`; its reply, committed to the session as the agent loop does, carries the recalled notes. */
	const claim = async (goal: string) => {
		const c = ctx();
		const ref = addItem(c, { title: "Migrations", goal });
		const out = (await fake.fire(
			"tool_result",
			{
				toolName: "backlog",
				input: { op: "claim", id: ref },
				content: [{ type: "text", text: "ok" }],
				details: {},
				isError: false,
			},
			c,
		)) as { content: Array<{ text: string }>; details: unknown } | undefined;
		session.appendMessage({
			role: "toolResult",
			toolCallId: `claim-${++call}`,
			toolName: "backlog",
			content: out?.content ?? [{ type: "text", text: "ok" }],
			details: out?.details ?? {},
			isError: false,
			timestamp: Date.now(),
		} as never);
		return out?.content.map((part) => part.text).join("\n") ?? "";
	};
	return { session, tool, claim };
}

describe("a durable memory the memory tool saved this session", () => {
	const GOAL = "Run the staging migrations";

	it("is not recalled again at a claim, whether it is pinned or found by words", async () => {
		const h = harness();
		const saved = await h.tool({ op: "set", title: TITLE, body: "Never run them against production", pinned: true }, [
			"Allow once",
		]);
		expect(saved.content[0].text).toMatch(/^Saved M\d+/);
		expect(await h.claim(GOAL)).not.toContain(TITLE);
	});

	it("is recalled again once edited elsewhere, or after a compaction summarized the save away", async () => {
		const h = harness();
		await h.tool({ op: "set", title: TITLE, pinned: true }, ["Allow once"]);
		const store = memoryStore(cwd);
		const [memory] = store.list("all", 10);
		store.set({ id: memory.id, body: "Edited by the user", author: "user" }, Date.now() + 1000);
		expect(await h.claim(GOAL)).toContain(TITLE);

		const after = harness();
		await after.tool({ op: "set", title: "Use tabs for migrations", pinned: true }, ["Allow once"]);
		const kept = after.session.appendMessage({ role: "user", content: "later", timestamp: Date.now() } as never);
		after.session.appendCompaction("Earlier work", kept, 100);
		expect(await after.claim("Use tabs for migrations")).toContain("Use tabs for migrations");
	});

	it("still lets a read-only result (get, search) leave the memory to the recall", async () => {
		const h = harness();
		memoryStore(cwd).set({ title: TITLE, pinned: true, author: "user" });
		await h.tool({ op: "search", query: "staging" });
		expect(await h.claim(GOAL)).toContain(TITLE);
	});
});
