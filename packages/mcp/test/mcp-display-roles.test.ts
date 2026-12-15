import { afterEach, describe, expect, it } from "vitest";
import type { McpServerConfig } from "../src/config.ts";
import { primaryTarget } from "../src/presentation/call-row.ts";
import { summarizeEnvelope } from "../src/presentation/envelope.ts";
import { publishToolRoles, resolveToolRoles } from "../src/roles.ts";
import { createMcpToolRenderers } from "../src/tool-definition.ts";

const config = { command: "x", roles: { reader: ["load"], search: ["find"], readOnly: ["peek"] } } as McpServerConfig;
const display = (tool: string, args: unknown = {}) =>
	createMcpToolRenderers(`srv/${tool}`, `mcp__srv__${tool}`).display!({ args, status: "done" });

afterEach(() => publishToolRoles(resolveToolRoles([])));

describe("role to kind", () => {
	it("maps reader and readOnly to read, search to search, else other", () => {
		publishToolRoles(resolveToolRoles([{ name: "srv", config }]));
		expect(display("load").kind).toBe("read");
		expect(display("peek").kind).toBe("read");
		expect(display("find").kind).toBe("search");
		expect(display("other").kind).toBe("other");
	});

	it("reads roles at render time and shows locations for reads only", () => {
		const args = { queries: [{ path: "a/b.ts", startLine: 3, endLine: 9 }] };
		expect(display("load", args).kind).toBe("other");
		publishToolRoles(resolveToolRoles([{ name: "srv", config }]));
		expect(display("load", args)).toMatchObject({
			summary: "a/b.ts:3-9",
			locations: [{ path: "a/b.ts", line: 3 }],
		});
		expect(display("find", args).locations).toBeUndefined();
	});
});

describe("primaryTarget", () => {
	it("strips purpose text and prefers the path with its range", () => {
		expect(primaryTarget({ reason: "why", mainGoal: "g", reasoning: "r", path: "x.ts", line: 4 })).toEqual({
			summary: "x.ts:4",
			locations: [{ path: "x.ts", line: 4 }],
		});
		expect(primaryTarget({ queries: [{ path: "x.ts", ranges: [{ startLine: 1, endLine: 5 }] }] }).summary).toBe(
			"x.ts:1-5",
		);
	});

	it("uses the first query and counts the rest", () => {
		const out = primaryTarget({ queries: [{ reasoning: "r", rgCommand: "rg foo ." }, { pattern: "b" }] });
		expect(out).toEqual({ summary: "rg foo . +1 more" });
	});

	it("names repositories, packages, keywords, and falls back to key=value", () => {
		expect(primaryTarget({ owner: "o", repo: "r", ref: "main" }).summary).toBe("o/r@main");
		expect(primaryTarget({ owner: "o", repo: "r", path: "src" }).summary).toBe("o/r:src");
		expect(primaryTarget({ packageName: "zod", version: "3" }).summary).toBe("zod@3");
		expect(primaryTarget({ keywords: ["a", "b"] }).summary).toBe("a b");
		expect(primaryTarget({ reason: "x", depth: 2, flag: true }).summary).toBe("depth=2 flag=true");
	});
});

describe("summarizeEnvelope", () => {
	it("summarizes reads", () => {
		expect(
			summarizeEnvelope({
				results: [{ status: "ok", data: { pagination: { offset: 0, length: 80 }, totalLines: 240 } }],
			}),
		).toBe("Read 1-80 of 240 lines");
		expect(summarizeEnvelope({ data: { totalLines: 120 } })).toBe("Read 120 lines");
		expect(summarizeEnvelope({ results: [{ totalLines: 10 }, { totalLines: 5 }, { status: "error" }] })).toBe(
			"Read 15 lines in 2 files · 1 failed",
		);
	});

	it("summarizes searches and trees", () => {
		expect(summarizeEnvelope({ matchCount: 14, matchedFiles: 4 })).toBe("14 matches in 4 files");
		expect(summarizeEnvelope({ matchCount: 0 })).toBe("0 matches");
		expect(summarizeEnvelope({ results: [{ matches: [1, 2], files: ["a"] }] })).toBe("2 matches in 1 file");
		expect(summarizeEnvelope({ summary: { fileCount: 38, dirCount: 6 } })).toBe("38 files · 6 dirs");
	});

	it("returns undefined for other shapes", () => {
		expect(summarizeEnvelope("text")).toBeUndefined();
		expect(summarizeEnvelope({ ok: true })).toBeUndefined();
		expect(summarizeEnvelope({ results: [{ status: "error" }] })).toBeUndefined();
	});

	it("sets the outcome of a done call from its structured content", () => {
		const result = {
			content: [{ type: "text" as const, text: "{}" }],
			structuredContent: { content: [], structuredContent: { matchCount: 2, matchedFiles: 1 } },
		};
		const shown = createMcpToolRenderers("srv/t").display!({ args: {}, result: result as never, status: "done" });
		expect(shown.outcome?.text).toBe("2 matches in 1 file");
		expect(shown.blocks[0]).toMatchObject({ type: "text", text: "{}" });
	});
});
