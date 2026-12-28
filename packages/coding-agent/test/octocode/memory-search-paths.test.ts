import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeSharedAgentDb } from "../../../db/src/api.ts";
import { memoryStore } from "../../src/octocode/memory/store.ts";
import { createMemoryTool } from "../../src/octocode/native/tools/memory/tool.ts";
import { fakeCtx, fakePermission } from "./fake-host.ts";

let root: string;
let cwd: string;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "octo-memory-paths-"));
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

const changes = () =>
	new Map([
		[
			path.join(cwd, "src", "retry.ts"),
			[
				{ agent: "swift-orca", at: Date.now() - 120_000, reason: "fix retry backoff" },
				{ agent: "calm-owl", at: Date.now() - 3_600_000 },
			],
		],
	]);

function memory(isSubagent = false) {
	const store = memoryStore(cwd);
	const tool = createMemoryTool(() => store, {
		isSubagent,
		permission: fakePermission(),
		editLog: () => ({ recent: (files: string[]) => new Map([...changes()].filter(([file]) => files.includes(file))) }),
	});
	const ctx = fakeCtx({ cwd });
	return {
		store,
		tool,
		search: async (params: Record<string, unknown>) => {
			const result = await tool.execute("t1", { op: "search", ...params } as never, undefined, undefined, ctx as never);
			return (result.content[0] as { text: string }).text;
		},
	};
}

describe("memory search with paths", () => {
	it.each([false, true])("declares paths after cursor, the existing order unchanged (subagent: %s)", (subagent) => {
		const keys = Object.keys(memory(subagent).tool.parameters.properties);
		expect(keys.indexOf("paths")).toBe(keys.indexOf("cursor") + 1);
	});

	it("lists the last changes of a named path, newest first", async () => {
		const text = await memory().search({ keywords: "retry", paths: ["src/retry.ts"] });
		expect(text).toContain("src/retry.ts changed:");
		expect(text).toMatch(/swift-orca "fix retry backoff"/);
		expect(text.indexOf("swift-orca")).toBeLessThan(text.indexOf("calm-owl"));
	});

	it("searches by paths alone and still asks for something to search", async () => {
		const { search } = memory();
		expect(await search({ paths: ["src/retry.ts"] })).toContain("src/retry.ts changed:");
		await expect(search({})).rejects.toThrow(/query, keywords, paths, kind or pinned/);
	});

	it("does not count a hit as a use of the note", async () => {
		const { store, search } = memory();
		store.set({ title: "Parquet exporter quirks", body: "flush before close", author: "agent" });
		expect(await search({ keywords: "parquet exporter" })).toContain("Parquet exporter quirks");
		expect(store.get(1)?.useCount).toBe(0);
	});

	it("gets full memories directly by paths (including folder anchors) or keywords, and marks them used", async () => {
		const { store, tool } = memory();
		fs.mkdirSync(path.join(cwd, "src", "ui"), { recursive: true });
		fs.writeFileSync(path.join(cwd, "src", "retry.ts"), "export const retry = 1;\n");
		fs.writeFileSync(path.join(cwd, "src", "ui", "footer.ts"), "export const footer = 1;\n");
		const retryNote = store.set(
			{
				title: "Retry jitter floor",
				body: "Always clamp jitter floor above 50ms when retrying rate limits in production.",
				kind: "gotcha",
				author: "agent",
			},
			Date.now(),
			undefined,
			["src/retry.ts"],
		).memory;
		store.finalizeSources(retryNote);
		const dirNote = store.set(
			{
				title: "UI glyph lint",
				body: "Route separator glyphs through glyphs::set() in all UI modules.",
				kind: "gotcha",
				author: "agent",
			},
			Date.now(),
			undefined,
			["src/ui"],
		).memory;
		store.finalizeSources(dirNote);

		const ctx = fakeCtx({ cwd });
		const byPath = await tool.execute(
			"g1",
			{ op: "get", paths: ["src/retry.ts"] } as never,
			undefined,
			undefined,
			ctx as never,
		);
		const pathText = (byPath.content[0] as { text: string }).text;
		expect(pathText).toContain("src/retry.ts changed:");
		expect(pathText).toContain("Always clamp jitter floor above 50ms");
		expect(store.get(retryNote.id)?.useCount).toBe(1);

		const bySubfile = await tool.execute(
			"g2",
			{ op: "get", paths: ["src/ui/footer.ts"] } as never,
			undefined,
			undefined,
			ctx as never,
		);
		expect((bySubfile.content[0] as { text: string }).text).toContain("Route separator glyphs through glyphs::set()");

		const byKeywords = await tool.execute(
			"g3",
			{ op: "get", keywords: "jitter floor rate limits" } as never,
			undefined,
			undefined,
			ctx as never,
		);
		expect((byKeywords.content[0] as { text: string }).text).toContain("Always clamp jitter floor above 50ms");
	});
});
