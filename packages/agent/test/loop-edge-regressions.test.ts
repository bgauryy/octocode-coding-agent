import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	type Message,
	type Model,
	planModel,
	type ToolCall,
} from "@octocodeai/octocode-ai";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentEvent, type AgentMessage, type AgentTool } from "../src/index.ts";
import { agentLoop, agentLoopContinue, makeAgent, runAgentLoopContinue } from "./utils/agent-factory.ts";

const ABANDONED_MESSAGE = planModel("tool-abort", {}).text ?? "";

const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const model: Model<"openai-responses"> = {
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
};

function assistant(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "openai-responses",
		provider: "openai",
		model: "mock",
		usage,
		stopReason,
		timestamp: Date.now(),
	};
}

const convertToLlm = (messages: AgentMessage[]): Message[] =>
	messages.filter((m) => m.role === "system" || m.role === "user" || m.role === "assistant" || m.role === "toolResult");

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe("core agent loop edge-case regressions", () => {
	const unhandled: unknown[] = [];
	const onUnhandled = (reason: unknown) => {
		unhandled.push(reason);
	};

	beforeEach(() => {
		unhandled.length = 0;
		process.on("unhandledRejection", onUnhandled);
	});

	afterEach(() => {
		process.off("unhandledRejection", onUnhandled);
	});

	it("observes rejected pending tool promises in agentLoop even when onAbandonedTools is undefined", async () => {
		const tool: AgentTool = {
			name: "work",
			label: "Work",
			description: "Work",
			parameters: Type.Object({ id: Type.String() }),
			async execute(_id, params) {
				if ((params as { id: string }).id === "a") await sleep(30);
				return { content: [{ type: "text", text: "ok" }], details: {} };
			},
		};
		const calls: ToolCall[] = [
			{ type: "toolCall", id: "call-a", name: "work", arguments: { id: "a" } },
			{ type: "toolCall", id: "call-b", name: "work", arguments: { id: "b" } },
		];
		await expect(
			(async () => {
				const stream = agentLoop(
					[{ role: "user", content: "go", timestamp: 1 }],
					{ messages: [], tools: [tool] },
					{ model, convertToLlm, toolExecution: "parallel" },
					undefined,
					() => {
						const mock = createAssistantMessageEventStream();
						queueMicrotask(() => mock.push({ type: "done", reason: "toolUse", message: assistant(calls, "toolUse") }));
						return mock;
					},
				);
				for await (const event of stream) {
					if (event.type === "tool_execution_start" && event.toolCallId === "call-b") {
						throw new Error("listener exploded without onAbandonedTools");
					}
					if (event.type === "tool_execution_end" && event.toolCallId === "call-a") {
						throw new Error("late end rejection");
					}
				}
			})(),
		).rejects.toThrow("listener exploded without onAbandonedTools");
		await sleep(80);
		expect(unhandled).toEqual([]);
	});

	it("drains in-flight tool_execution_update events before tool_execution_end even when abandoned on abort", async () => {
		const controller = new AbortController();
		const timeline: string[] = [];
		const slowIgnoredTool: AgentTool = {
			name: "hang",
			label: "Hang",
			description: "Hang",
			parameters: Type.Object({}),
			abortGraceMs: 25,
			execute: (_id, _args, _signal, onUpdate) =>
				new Promise((resolve) => {
					onUpdate?.({ content: [{ type: "text", text: "progress" }], details: {} });
					setTimeout(() => controller.abort(), 5);
					setTimeout(() => resolve({ content: [{ type: "text", text: "late" }], details: {} }), 120);
				}),
		};
		const stream = agentLoop(
			[{ role: "user", content: "go", timestamp: 1 }],
			{ messages: [], tools: [slowIgnoredTool] },
			{ model, convertToLlm },
			controller.signal,
			() => {
				const mock = createAssistantMessageEventStream();
				queueMicrotask(() =>
					mock.push({
						type: "done",
						reason: "toolUse",
						message: assistant([{ type: "toolCall", id: "t1", name: "hang", arguments: {} }], "toolUse"),
					}),
				);
				return mock;
			},
		);
		// Test via runAgentLoop-style async sink through EventStream observation:
		for await (const event of stream) {
			if (event.type === "tool_execution_update") {
				await sleep(35);
				timeline.push("update_done");
			}
			if (event.type === "tool_execution_end") {
				timeline.push(`end:${JSON.stringify(event.result.content).includes(ABANDONED_MESSAGE)}`);
			}
		}
		expect(timeline).toEqual(["update_done", "end:true"]);
	});

	it("waits for lingering abandoned tool execution before Agent.waitForIdle() resolves", async () => {
		let lingeringFinished = false;
		const slowIgnoredTool: AgentTool = {
			name: "lingering",
			label: "Lingering",
			description: "Lingering",
			parameters: Type.Object({}),
			abortGraceMs: 20,
			execute: () =>
				new Promise((resolve) => {
					setTimeout(() => {
						lingeringFinished = true;
						resolve({ content: [{ type: "text", text: "finished cleanup" }], details: {} });
					}, 120);
				}),
		};
		let turn = 0;
		const agent = makeAgent({
			initialState: { model, tools: [slowIgnoredTool] },
			streamFn: () => {
				const mock = createAssistantMessageEventStream();
				const current = turn++;
				queueMicrotask(() => {
					const msg =
						current === 0
							? assistant([{ type: "toolCall", id: "t1", name: "lingering", arguments: {} }], "toolUse")
							: assistant([{ type: "text", text: "done" }], "stop");
					mock.push({ type: "done", reason: current === 0 ? "toolUse" : "stop", message: msg });
				});
				return mock;
			},
		});
		agent.subscribe((event) => {
			if (event.type === "tool_execution_start") {
				setTimeout(() => agent.abort(), 5);
			}
		});
		await agent.prompt("run lingering");
		await agent.waitForIdle();
		expect(lingeringFinished).toBe(true);
		expect(agent.state.isStreaming).toBe(false);
	});

	it("restores uncommitted drained steering and follow-up messages when prepareInput aborts", async () => {
		const s1: AgentMessage = { role: "user", content: "steer-1", timestamp: 2 };
		const s2: AgentMessage = { role: "user", content: "steer-2", timestamp: 3 };
		const f1: AgentMessage = { role: "user", content: "follow-1", timestamp: 4 };
		const agent = makeAgent({
			initialState: {
				model,
				messages: [
					{ role: "user", content: "initial", timestamp: 1 },
					assistant([{ type: "text", text: "initial reply" }], "stop"),
				],
			},
			steeringMode: "all",
			prepareInput: async (batch, signal, commit) => {
				if (batch.kind === "steer") {
					const first = batch.messages[0];
					if (first) await commit([first], signal);
					agent.abort();
					return { messages: batch.messages.slice(1), stop: true };
				}
				agent.abort();
				return { messages: batch.messages, stop: true };
			},
			streamFn: () => {
				throw new Error("should not sample after abort in prepareInput");
			},
		});

		agent.steer(s1);
		agent.steer(s2);
		agent.followUp(f1);

		await agent.continue();

		// s1 was committed before abort; s2 and f1 were not committed and stay queued in order.
		expect(agent.state.messages).toContain(s1);
		expect(agent.state.messages).not.toContain(s2);
		expect(agent.peekQueuedMessages()).toEqual([s2]);
		agent.clearSteeringQueue();
		expect(agent.peekQueuedMessages()).toEqual([f1]);
	});

	it("rejects agentLoopContinue and runAgentLoopContinue on system-only context", async () => {
		const systemOnly = [{ role: "system" as const, content: "system prompt", timestamp: 1 }];
		expect(() =>
			agentLoopContinue({ messages: systemOnly, tools: [] }, { model, convertToLlm }, undefined, () => {
				throw new Error("unused");
			}),
		).toThrow("Cannot continue: no messages in context");
		await expect(
			runAgentLoopContinue(
				{ messages: systemOnly, tools: [] },
				{ model, convertToLlm },
				() => {},
				undefined,
				() => {
					throw new Error("unused");
				},
			),
		).rejects.toThrow("Cannot continue: no messages in context");
	});

	it("declares and executes tools added to agent.state.tools during prepareInput on turn 0", async () => {
		const extraTool: AgentTool = {
			name: "extra",
			label: "Extra",
			description: "Extra tool",
			parameters: Type.Object({}),
			execute: async () => ({ content: [{ type: "text", text: "extra-ran" }], details: {} }),
		};
		const seenAddedTools: string[][] = [];
		let turn = 0;
		const agent = makeAgent({
			initialState: { model, systemPrompt: "Base", tools: [] },
			prepareInput: async (batch) => {
				agent.state.tools = [extraTool];
				return { messages: batch.messages };
			},
			streamFn: (_model, context) => {
				seenAddedTools.push(
					context.messages.flatMap((m) => (m.role === "system" ? (m.toolsAdded ?? []).map((t) => t.name) : [])),
				);
				const mock = createAssistantMessageEventStream();
				const current = turn++;
				queueMicrotask(() => {
					const msg =
						current === 0
							? assistant([{ type: "toolCall", id: "c1", name: "extra", arguments: {} }], "toolUse")
							: assistant([{ type: "text", text: "done" }], "stop");
					mock.push({ type: "done", reason: current === 0 ? "toolUse" : "stop", message: msg });
				});
				return mock;
			},
		});

		await agent.prompt("activate extra");

		expect(seenAddedTools[0]).toEqual(["extra"]);
		const results = agent.state.messages.filter((m) => m.role === "toolResult");
		expect(results).toHaveLength(1);
		expect(results[0]?.isError).toBe(false);
	});

	it("runs prepareArguments before concurrency/mayStart in EarlyToolCalls and only fires onDiscarded when beforeToolCall saw the call", async () => {
		const seenMayStartModes: unknown[] = [];
		const schema = Type.Object({ mode: Type.String() });
		const preparedTool: AgentTool<typeof schema> = {
			name: "prep",
			label: "Prep",
			description: "Prep",
			parameters: schema,
			prepareArguments: (raw) => {
				const input = raw as { mode?: string };
				return { mode: input.mode === "alias-write" ? "exclusive" : (input.mode ?? "shared") };
			},
			concurrency: (args) => (args.mode === "exclusive" ? "exclusive" : "shared"),
			execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
		};
		let turn = 0;
		const log: string[] = [];
		const stream = agentLoop(
			[{ role: "user", content: "go", timestamp: 1 }],
			{ messages: [], tools: [preparedTool] },
			{
				model,
				convertToLlm,
				earlyStart: {
					mayStart: (toolCall) => {
						seenMayStartModes.push(toolCall.arguments);
						return true;
					},
				},
			},
			undefined,
			() => {
				const mock = createAssistantMessageEventStream();
				if (turn++ > 0) {
					queueMicrotask(() =>
						mock.push({ type: "done", reason: "stop", message: assistant([{ type: "text", text: "ok" }]) }),
					);
					return mock;
				}
				void (async () => {
					const c1: ToolCall = { type: "toolCall", id: "c1", name: "prep", arguments: { mode: "alias-write" } };
					const c2: ToolCall = { type: "toolCall", id: "c2", name: "prep", arguments: { mode: "shared" } };
					const partial = assistant([], "toolUse");
					mock.push({ type: "start", partial });
					partial.content.push(c1);
					mock.push({ type: "toolcall_start", contentIndex: 0, partial });
					mock.push({ type: "toolcall_end", contentIndex: 0, toolCall: c1, partial });
					partial.content.push(c2);
					mock.push({ type: "toolcall_start", contentIndex: 1, partial });
					mock.push({ type: "toolcall_end", contentIndex: 1, toolCall: c2, partial });
					await sleep(10);
					log.push("stream:end");
					mock.push({ type: "done", reason: "toolUse", message: assistant([c1, c2], "toolUse") });
				})();
				return mock;
			},
		);
		for await (const _ of stream);
		// Because prepareArguments normalized "alias-write" -> "exclusive", concurrency resolved to "exclusive" and closed early-start before mayStart!
		expect(seenMayStartModes).toEqual([]);

		// Now verify onDiscarded does NOT fire when schema validation fails before beforeToolCall (or when beforeToolCall is absent).
		const discarded: string[] = [];
		let beforeCalled = 0;
		const invalidStream = agentLoop(
			[{ role: "user", content: "go", timestamp: 1 }],
			{ messages: [], tools: [preparedTool] },
			{
				model,
				convertToLlm,
				earlyStart: {
					mayStart: () => true,
					onDiscarded: (id) => discarded.push(id),
				},
				beforeToolCall: async () => {
					beforeCalled++;
					return undefined;
				},
			},
			undefined,
			() => {
				const mock = createAssistantMessageEventStream();
				void (async () => {
					const invalidCall: ToolCall = {
						type: "toolCall",
						id: "bad-1",
						name: "prep",
						arguments: { mode: { nested: true } },
					};
					const partial = assistant([], "error");
					mock.push({ type: "start", partial });
					partial.content.push(invalidCall);
					mock.push({ type: "toolcall_start", contentIndex: 0, partial });
					mock.push({ type: "toolcall_end", contentIndex: 0, toolCall: invalidCall, partial });
					partial.content.push({ type: "text", text: "later" });
					mock.push({ type: "text_start", contentIndex: 1, partial });
					await sleep(15);
					mock.push({ type: "error", reason: "error", error: assistant([invalidCall], "error") });
				})();
				return mock;
			},
		);
		const seenEvents: AgentEvent[] = [];
		for await (const event of invalidStream) seenEvents.push(event);
		expect(beforeCalled).toBe(0);
		expect(discarded).toEqual([]);
	});
});
