/**
 * `permission/gate-lists.json` is the one source of the lists Rust decides git state and plan mode from: TypeScript owns
 * it by hand and the addon embeds it. This holds its shape and the names it shares with TypeScript definitions.
 */
import { readFileSync } from "node:fs";
import { MCP_MANAGE_TOOL_NAME } from "@octocodeai/octocode-common/mcp-names";
import { describe, expect, it } from "vitest";

interface GateLists {
	gitState: Record<"optionArgs" | "stashReads" | "treeChanges" | "historyChanges" | "branchCreate", string[]>;
	planMode: {
		reads: string[];
		readOps: Record<string, string[]>;
		mcpManage: { tool: string; reads: string[] };
	};
}

const lists = JSON.parse(
	readFileSync(new URL("../../src/octocode/permission/gate-lists.json", import.meta.url), "utf8"),
) as GateLists;

describe("gate-lists.json", () => {
	it("holds every list the git-state and plan-mode decisions read, sorted and without duplicates", () => {
		const all = [
			...Object.values(lists.gitState),
			lists.planMode.reads,
			lists.planMode.mcpManage.reads,
			...Object.values(lists.planMode.readOps),
		];
		for (const list of all) {
			expect(list.length).toBeGreaterThan(0);
			expect(new Set(list).size).toBe(list.length);
			expect(list).toEqual([...list].sort());
		}
		expect(Object.keys(lists.planMode.readOps).length).toBeGreaterThan(0);
	});

	it("names the MCP feature's own tool as the product registers it", () => {
		expect(lists.planMode.mcpManage.tool).toBe(MCP_MANAGE_TOOL_NAME);
	});
});
