import { afterEach, describe, expect, it, vi } from "vitest";
import { type JsonObject, validateToolArguments } from "@octocodeai/octocode-ai";
import { NATIVE_TOOL_TIERS } from "@octocodeai/octocode-contracts/config";
import { deferredInputSchema } from "../../../mcp/src/api.ts";
import { createMcpManageTool } from "../../../mcp/src/manage-tool.ts";
import octocode from "../../src/octocode/index.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

// One representative first call per built-in. Check both the advertised schema and the
// validation schema. No tool is executed, including the file and shell examples.
const examples: Record<string, JsonObject> = {
	agent: { task: "Review the README for stale links." },
	archive: { op: "list", limit: 5 },
	askUser: { questions: [{ type: "text", question: "Which directory contains the report?" }] },
	backlog: { op: "get", id: "B12" },
	backlogPlan: { op: "list", limit: 5 },
	bash: { command: "pwd" },
	codemode: { code: "return 2 + 2" },
	compact: { focus: "Keep the last test result." },
	configuration: { op: "get", id: "terminal.nextSteps" },
	coordinate: { action: "list" },
	edit: { queries: [{ path: "example.txt", edits: [{ oldText: "one", newText: "two" }] }] },
	file: { queries: [{ type: "write", path: "example.txt", content: "one" }] },
	mcp: { intent: "tools", tool: "archive" },
	memory: { op: "list", scope: "session" },
	models: { routes: false },
	notify: { op: "list" },
	render: { type: "status", title: "Test summary", body: "Ready" },
	sendMessage: { to: "reviewer", message: "Please check the README." },
	skill: { names: ["review"] },
	web: { query: "Octocode documentation", maxResults: 3 },
};

afterEach(() => vi.unstubAllEnvs());

describe("first calls from the model", () => {
	it.each(["direct", "usage"])("accepts a documented call for every tool in %s mode", async (mode) => {
		vi.stubEnv("OCTOCODE_HOME", tmp());
		for (const key of ["OCTOCODE_SUBAGENT", "OCTOCODE_READ_ONLY", "OCTOCODE_BROWSER_VISIBLE"])
			vi.stubEnv(key, undefined);
		const host = fakeHost({ mcpExposure: mode });
		Object.assign(host.api.session, { getName: () => undefined });
		await octocode(host.api);
		const ctx = fakeCtx({ cwd: tmp(), hasUI: true });
		Object.assign(ctx.ui, { onTerminalInput: () => () => undefined });
		await host.fire("session_start", { type: "session_start", reason: "startup" }, ctx);
		const manager = createMcpManageTool({
			servers: () => [],
			restart: async () => undefined,
			stop: async () => undefined,
		});
		expect(Object.keys(examples).sort()).toEqual(Object.keys(NATIVE_TOOL_TIERS).sort());
		for (const [name, fields] of Object.entries(examples)) {
			const tool = name === "mcp" ? manager : host.tools.get(name);
			expect(tool, name).toBeDefined();
			expect(tool.description.trim().length, name).toBeGreaterThan(0);
			const args = { ...fields, reason: "Inspect the sample project." };
			const call = { type: "toolCall" as const, id: "example", name, arguments: args };
			for (const schema of [tool.parameters, tool.validationParameters ?? tool.parameters]) {
				expect(
					() =>
						validateToolArguments({ name, description: tool.description, parameters: schema }, structuredClone(call)),
					name,
				).not.toThrow();
			}
			const full = deferredInputSchema(tool.parameters);
			if (!full) continue;
			const direct = (full as { properties: Record<string, { description?: string }> }).properties;
			const hints = Object.entries(tool.parameters.properties as Record<string, { description?: string }>).filter(
				([, entry]) => entry.description,
			);
			expect(hints.length, name).toBeGreaterThan(0);
			for (const [key, hint] of hints) expect(direct[key].description, name + "." + key).toContain(hint.description);
			expect(Object.keys(tool.parameters.properties).sort(), name).toEqual(Object.keys(direct).sort());
		}
	});
});
