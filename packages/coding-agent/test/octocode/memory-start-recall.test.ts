import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeSharedAgentDb } from "../../../db/src/api.ts";
import { openBacklog } from "../../src/octocode/backlog/context.ts";
import { registerMemory } from "../../src/octocode/memory/register.ts";
import { memoryStore } from "../../src/octocode/memory/store.ts";
import { Subcommands } from "../../src/octocode/shared/commands.ts";
import { fakeCtx, fakeHost, fakePermission } from "./fake-host.ts";

let root: string;
let cwd: string;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "octo-start-recall-"));
	cwd = path.join(root, "repo");
	fs.mkdirSync(cwd);
	vi.stubEnv("OCTOCODE_HOME", path.join(root, "home"));
	vi.stubEnv("OCTOCODE_AGENT_DB", "");
	vi.stubEnv("OCTOCODE_MEMORY_AUTO", "");
});

afterEach(() => {
	closeSharedAgentDb();
	vi.unstubAllEnvs();
	fs.rmSync(root, { recursive: true, force: true });
});

function setup() {
	const fake = fakeHost();
	registerMemory(fake.api, { commands: new Subcommands(), isSubagent: false, permission: fakePermission() });
	const ctx = fakeCtx({ cwd, hasUI: true, mode: "rpc" });
	Object.assign(ctx, { isProjectTrusted: () => true });
	Object.assign(ctx.sessionManager, { getBranch: () => [] });
	return {
		ctx,
		start: (prompt: string, messageType = "user") =>
			fake.fire(
				"before_agent_start",
				{ systemPromptOptions: { sections: {}, contextFiles: [] }, prompt, messageType },
				ctx,
			) as Promise<any>,
	};
}

describe("recall at task start only", () => {
	it("does not spend the user search on a custom wake with pins", async () => {
		const { ctx, start } = setup();
		const branch: unknown[] = [];
		Object.assign(ctx.sessionManager, { getBranch: () => branch });
		memoryStore(cwd).set({ title: "Use short sentences", pinned: true, author: "user" });
		memoryStore(cwd).set({ title: "Parser rewrite plan", body: "tokens first", author: "agent" });
		const wake = await start("Parser rewrite", "custom");
		expect(wake.message.details.ids).toEqual([1]);
		branch.push({ type: "custom_message", id: "wake", ...wake.message });
		expect((await start("Parser rewrite")).message.details.ids).toEqual([2]);
	});

	it("uses the current step on continue and reopens recall when it changes", async () => {
		const { ctx, start } = setup();
		const branch: unknown[] = [];
		Object.assign(ctx.sessionManager, { getBranch: () => branch });
		const { store, actor } = openBacklog(ctx, { isSubagent: false });
		memoryStore(cwd).set({ title: "Parser rewrite plan", body: "tokens first", author: "agent" });
		memoryStore(cwd).set({ title: "Exporter flush rule", body: "flush before close", author: "agent" });
		const first = store.tasks.add({ goal: "Parser rewrite", state: "ongoing" }, actor);
		const next = store.tasks.add({ goal: "Exporter flush" }, actor);
		const hit = await start("continue");
		expect(hit.message.details.ids).toEqual([1]);
		expect(hit.message.details.recallKey).not.toContain(first.goal);
		branch.push({ type: "custom_message", id: "hit", ...hit.message });
		expect(await start("Exporter flush")).toBeUndefined();
		store.tasks.update(first.ref, { state: "done", result: "Parser updated" }, actor);
		store.tasks.update(next.ref, { state: "ongoing" }, actor);
		expect((await start("continue")).message.details.ids).toEqual([2]);
	});

	it("searches the span's first prompt and, once that injection is in context, later prompts get nothing by their words", async () => {
		memoryStore(cwd).set({ title: "Parser rewrite plan", body: "tokens first", author: "agent" });
		memoryStore(cwd).set({ title: "Exporter flush rule", body: "flush before close", author: "agent" });
		const { ctx, start } = setup();
		const branch: unknown[] = [];
		Object.assign(ctx.sessionManager, { getBranch: () => branch });
		const first = await start("how is the parser rewrite going?");
		expect(first.message.details.ids).toEqual([1]);
		branch.push({
			type: "custom_message",
			id: "m1",
			customType: first.message.customType,
			content: first.message.content,
			details: first.message.details,
		});
		// A later prompt that names another note recalls nothing by its words: the model asks with the memory tool.
		expect(await start("and what about the exporter flush rule?")).toBeUndefined();
	});
});

describe("start recall by the active item's goal", () => {
	it("recalls a memory that only the goal matches; with no active item nothing changes", async () => {
		memoryStore(cwd).set({ title: "Parquet exporter quirks", body: "flush before close", author: "agent" });
		const none = setup();
		expect(await none.start("continue please")).toBeUndefined();

		const { ctx, start } = setup();
		const { store } = openBacklog(ctx, { isSubagent: false });
		const item = store.add({ title: "Exports", goal: "Fix the parquet exporter", createdBy: "t" });
		expect(await start("continue please")).toBeUndefined();
		store.update(
			item.ref,
			{ state: "ongoing", why: "Exports lose rows" },
			{ id: ctx.sessionManager.getSessionId(), surface: "tool" },
		);
		const result = await start("continue please");
		expect(result.message.details.ids).toEqual([1]);
	});
});
