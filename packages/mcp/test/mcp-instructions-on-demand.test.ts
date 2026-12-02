import { describe, expect, it, vi } from "vitest";
import type { ToolContext } from "../../coding-agent/src/core/features/types.ts";
import { tmp } from "../../coding-agent/test/octocode/helpers.ts";
import { createMcpManageTool, type McpManageOperations } from "../src/manage-tool.ts";
import { McpPresentation, type McpPresentationMode } from "../src/presentation/index.ts";

/**
 * Only a tool's schema is ever deferred: whatever its exposure, the prompt shows the server's instructions and every
 * tool's whole description, and the `mcp` tool loads the schema.
 */
describe("deferral defers only the schema", () => {
	const instructions = "Pick a model that fits this machine before running a task.";
	const runTask = {
		name: "run_task",
		description: [
			"Run a task on a local model.",
			"<when>Offload ten or more similar items, or an input over 2,000 tokens.</when>",
			"",
			"Check 3 to 5 answers before relying on the rest.",
		].join("\n"),
		inputSchema: {
			type: "object" as const,
			properties: { task: { type: "string", description: "What to run." } },
			required: ["task"],
		},
	};
	const models = { name: "models", description: "List installed models.", inputSchema: { type: "object" as const } };
	const wholeEntry = [
		"- run_task: Run a task on a local model.",
		"  <when>Offload ten or more similar items, or an input over 2,000 tokens.</when>",
		"",
		"  Check 3 to 5 answers before relying on the rest.",
	].join("\n");

	const block = (
		mode: McpPresentationMode,
		declared: string[],
		deferral: { deferred: string[]; onDemand?: string[] },
	) => {
		const presentation = new McpPresentation({ agentDir: tmp, mode: () => mode });
		presentation.sync("freellama", "freellama", instructions, [runTask, models]);
		return (
			presentation.describe("freellama", declared, instructions, true, {
				deferred: new Set(deferral.deferred),
				...(deferral.onDemand ? { onDemand: new Set(deferral.onDemand) } : {}),
			}).contract ?? ""
		);
	};

	it("lists every on-demand tool with its whole description under the server's instructions", () => {
		for (const mode of ["declared", "compact", "json"] as const) {
			const text = block(mode, [], { deferred: [], onDemand: ["run_task", "models"] });
			expect(text, mode).toContain(instructions);
			expect(text, mode).toContain(wholeEntry);
			expect(text, mode).toContain("- models: List installed models.");
			// The schema waits for the load.
			expect(text, mode).not.toContain("What to run.");
		}
	});

	it("gives a deferred tool its whole description where its declaration does not carry it", () => {
		for (const mode of ["compact", "json"] as const) {
			const text = block(mode, ["run_task", "models"], { deferred: ["run_task"] });
			expect(text, mode).toContain(wholeEntry);
		}
		// `declared`: the thin declaration carries the description, so the block names the tool only.
		const declared = block("declared", ["run_task", "models"], { deferred: ["run_task"] });
		expect(declared).toContain(instructions);
		expect(declared.split("\n")).toContain("- run_task");
	});

	it("sends the instructions with the first one-tool read of a server whose prompt block lacks them", async () => {
		const operations: McpManageOperations = {
			servers: () => [{ name: "freellama", state: "connected · 1 tool", connected: true }],
			tools: () => [
				{
					name: "run_task",
					description: "Run a task.",
					inputSchema: { type: "object" },
					exposure: "onDemand" as const,
				},
			],
			instructions: () => instructions,
			// The server connected after the block was described, so the block does not hold them.
			instructionsInPrompt: () => false,
			restart: vi.fn(async () => undefined),
			stop: vi.fn(async () => undefined),
		};
		const tool = createMcpManageTool(operations);
		const read = async () =>
			(
				(
					await tool.execute(
						"call",
						{ intent: "tools", server: "freellama", tool: "run_task" } as never,
						new AbortController().signal,
						undefined,
						{ hasUI: false } as unknown as ToolContext,
					)
				).content[0] as { text: string }
			).text;
		const first = await read();
		expect(first).toMatch(/^Instructions:\nPick a model/);
		expect(first).toContain("run_task [onDemand] — Run a task.");
		expect(await read()).not.toContain("Pick a model");
	});
});
