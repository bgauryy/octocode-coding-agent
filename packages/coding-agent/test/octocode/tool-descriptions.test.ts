import { beforeAll, describe, expect, it } from "vitest";
import { validateToolArguments } from "../../../ai/src/utils/validation.ts";
import { MemoryStore } from "../../src/octocode/memory/store.ts";
import { openAgentDb } from "../../src/storage/database.ts";
import { registerArchiveTool } from "../../src/octocode/native/tools/archive/tool.ts";
import { createMemoryTool } from "../../src/octocode/native/tools/memory/tool.ts";
import { timerTool } from "../../src/octocode/native/tools/notify/tool.ts";
import { captureMain, type AgentContext } from "./agent-context/capture.ts";
import { fakeHost, fakePermission } from "./fake-host.ts";
import path from "node:path";
import { tmp } from "./helpers.ts";

type Schema = { properties: Record<string, { description?: string }> };
const fields = (tool: { parameters: unknown }) => (tool.parameters as Schema).properties;

describe("tool descriptions say when to use the tool", () => {
	it("notify defines set and gives seconds and the cron form", () => {
		const tool = timerTool({} as never);
		const p = fields(tool);
		expect(p.after?.description).toMatch(/seconds/i);
		expect(p.every?.description).toMatch(/seconds/i);
		expect(p.deadline?.description).toMatch(/seconds/i);
		expect(p.cron?.description).toMatch(/5-field/);
	});

	it("memory describes query and keywords", () => {
		const db = openAgentDb(path.join(tmp(), "memory.db"));
		const memory = createMemoryTool(() => new MemoryStore(db, "repo"), {
			isSubagent: false,
			permission: fakePermission(),
		});
		expect(fields(memory).query?.description).toBeTruthy();
		expect(fields(memory).keywords?.description).toBeTruthy();
	});

	it("declares the configured pool size in the first request", async () => {
		const context = await captureMain({ subagents: { maxPool: 100 } });
		expect(context.tools.find((tool) => tool.name === "agent")?.description).toContain("(100 pooled)");
	}, 120000);

	describe("as the main session declares them", () => {
		let context: AgentContext;
		beforeAll(async () => {
			context = await captureMain();
		}, 120_000);
		const declared = (name: string) => context.tools.find((tool) => tool.name === name)!;

		it("file asks for exactly one of queries or patch and describes path", () => {
			expect(declared("file").description).toMatch(/^One of `queries` or `patch`/);
			const query = (declared("file").parameters as { properties: { queries: { items: Schema } } }).properties.queries
				.items;
			expect(query.properties.path?.description).toBeTruthy();
		});

		it("web asks for exactly one of url or query", () => {
			expect(declared("web").description).toMatch(/exactly one of url \(.*\) or query/);
		});
	});
});

describe("the archive schema", () => {
	it.each([false, true])("accepts query and agentId once declared (subagent: %s)", (subagent) => {
		const fake = fakeHost();
		registerArchiveTool(fake.api, subagent ? { isSubagent: true } : undefined);
		const archive = fake.tools.get("archive");
		const props = Object.keys(archive.parameters.properties);
		expect(props.filter((key) => key === "query")).toHaveLength(1);
		const arguments_ = { reason: "r", op: "search", source: "profile", query: "x", agentId: "a", request: 1 };
		expect(() =>
			validateToolArguments(archive, { type: "toolCall", id: "c", name: "archive", arguments: arguments_ } as never),
		).not.toThrow();
	});
});
