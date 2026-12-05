import { describe, expect, it } from "vitest";
import { toolKind } from "../../src/server/events.ts";

describe("ACP tool kind", () => {
	it("knows the native tools by name where no display is at hand (permission, question, history replay)", () => {
		expect(toolKind("bash")).toBe("execute");
		expect(toolKind("file")).toBe("edit");
		expect(toolKind("web")).toBe("fetch");
	});

	it("leaves MCP and unknown tools at the default", () => {
		expect(toolKind("mcp__octocode__localSearch")).toBe("other");
		expect(toolKind("localSearch")).toBe("other");
		expect(toolKind("toString")).toBe("other");
	});

	it("takes the display's kind first; a subagent display has no ACP kind", () => {
		expect(toolKind("mcp__srv__read", { title: "Read", kind: "read", blocks: [] })).toBe("read");
		expect(toolKind("bash", { title: "Run", kind: "search", blocks: [] })).toBe("search");
		expect(toolKind("agent", { title: "Agent", kind: "agent", blocks: [] })).toBe("other");
	});
});
