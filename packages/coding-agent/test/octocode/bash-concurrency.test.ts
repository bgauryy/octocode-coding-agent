import type { AgentTool } from "@octocodeai/octocode-agent-core";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	type Message,
	type Model,
} from "@octocodeai/octocode-ai";
import { createEmptyUsage } from "@octocodeai/octocode-ai/utils/assistant-message";
import { beforeAll, describe, expect, it } from "vitest";
import { Agent } from "../helpers/runtime-agent.ts";
import { resolveToolConcurrency } from "@octocodeai/octocode-agent-core";
import { registerBashTool } from "../../src/octocode/native/tools/bash/tool.ts";
import { BashJobs } from "../../src/octocode/files/bash-jobs.ts";
import { bashConcurrency } from "../../src/octocode/files/bash/mutation.ts";
import { shellParserReady } from "../../src/octocode/permission/shell/mutation.ts";
import { Subcommands } from "../../src/octocode/shared/commands.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

const model = {
	id: "mock",
	name: "mock",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://example.invalid",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 2048,
} as Model<"openai-responses">;

/** RFC 2026-11-11 core tools, step B5: a mutating bash command runs alone in its message; reads stay concurrent. */
beforeAll(() => shellParserReady());

describe("how a bash call is ordered in its message", () => {
	it.each([
		"git add x",
		"git commit -m y",
		"echo a > out.txt",
		"rm -rf build",
		"sed -i s/a/b/ file.ts",
		"npm install",
		"touch /tmp/marker",
		'echo x > "$F"',
		"PATH=/tmp/x cat a.ts",
	])("runs %j alone", (command) => {
		expect(bashConcurrency({ command })).toBe("exclusive");
	});

	it.each(["rg -n foo src", "git status", "git log --oneline -n 5", "ls -la", "cat a.ts | wc -l", "git diff"])(
		"runs %j alongside other calls",
		(command) => {
			expect(bashConcurrency({ command })).toBe("shared");
		},
	);

	it("reads a PowerShell command by its own classifier: only one it knows as a read runs alongside", () => {
		expect(bashConcurrency({ type: "powershell", command: "ls" })).toBe("shared");
		expect(bashConcurrency({ type: "powershell", command: "Remove-Item x" })).toBe("exclusive");
	});

	it("is what the registered tool declares", () => {
		const { api, tools } = fakeHost();
		registerBashTool(api, new Subcommands(), new BashJobs(tmp()), () => ({}));
		const tool = tools.get("bash");
		expect(resolveToolConcurrency(tool, { command: "git commit -m y" })).toBe("exclusive");
		expect(resolveToolConcurrency(tool, { command: "git status" })).toBe("shared");
	});
});

describe.runIf(process.platform !== "win32")("two bash calls of one message (V9)", () => {
	const run = async (commands: string[]) => {
		const { api, tools } = fakeHost();
		registerBashTool(api, new Subcommands(), new BashJobs(tmp()), () => ({ backgroundAfterSeconds: 0 }));
		const bash = tools.get("bash");
		const ctx = fakeCtx({ cwd: tmp() });
		const spans: Array<{ command: string; start: number; end: number }> = [];
		const tool: AgentTool = {
			...bash,
			concurrency: (args) => resolveToolConcurrency(bash, args),
			execute: async (id, params, signal, update) => {
				const start = Date.now();
				const result = await bash.execute(id, params, signal, update, ctx);
				spans.push({ command: (params as { command: string }).command, start, end: Date.now() });
				return result;
			},
		};
		let requests = 0;
		const agent = new Agent({
			initialState: { model, tools: [tool] },
			convertToLlm: (messages) => messages.filter((message) => message.role !== "toolResult") as Message[],
			streamFn: () => {
				const output = createAssistantMessageEventStream();
				const calls = commands.map((command, index) => ({
					type: "toolCall" as const,
					id: `t${index}`,
					name: "bash",
					arguments: { command, reason: "fixture" },
				}));
				const message: AssistantMessage = {
					role: "assistant",
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: createEmptyUsage(),
					timestamp: Date.now(),
					stopReason: requests++ === 0 ? "toolUse" : "stop",
					content: requests === 1 ? calls : [{ type: "text", text: "done" }],
				};
				queueMicrotask(() => output.push({ type: "done", reason: message.stopReason as "toolUse" | "stop", message }));
				return output;
			},
		});
		await agent.prompt("run them");
		return spans.sort((a, b) => a.start - b.start);
	};

	it("starts the second mutating command after the first one ended", async () => {
		const [first, second] = await run(["sleep 0.4; echo a > one.txt", "echo b > two.txt"]);
		expect(first.command).toContain("one.txt");
		expect(second.start).toBeGreaterThanOrEqual(first.end);
	});

	it("runs two read-only commands at the same time", async () => {
		const [first, second] = await run(["sleep 0.4; ls", "sleep 0.4; ls -la"]);
		expect(second.start).toBeLessThan(first.end);
	});
});
