import { type AgentEvent, type AgentMessage, type AgentTool, type StreamFn } from "@octocodeai/octocode-agent-core";
import { type AssistantMessage, createAssistantMessageEventStream, type Model } from "@octocodeai/octocode-ai";
import { Type } from "typebox";
import { afterAll, describe, expect, it } from "vitest";
import { sessionLane } from "../../src/core/agent-session/session-agent.ts";
import { createRustRuntime, RuntimeAgent } from "../../src/core/runtime-agent/index.ts";
import { isRustCoreNapiAvailable } from "../../src/core/rust-core/napi-bridge.ts";
import { processRuntime, SharedRuntime } from "../../src/core/rust-core/shared-runtime.ts";

/** RuntimeAgent on the real Rust runtime (the addon); skipped when `target/release/octocode-core.node` is not built. */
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
const assistant = (
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"],
): AssistantMessage => ({
	role: "assistant",
	content,
	api: "openai-responses",
	provider: "openai",
	model: "mock",
	usage,
	stopReason,
	timestamp: Date.now(),
});
const schema = Type.Object({ value: Type.String() });

function scripted(...replies: AssistantMessage[]): StreamFn {
	let requests = 0;
	return () => {
		const reply = replies[requests++] ?? assistant([{ type: "text", text: "done" }], "stop");
		const stream = createAssistantMessageEventStream();
		queueMicrotask(() => stream.push({ type: "done", reason: reply.stopReason as "stop" | "toolUse", message: reply }));
		return stream;
	};
}

const runtime = isRustCoreNapiAvailable() ? createRustRuntime() : undefined;
afterAll(() => runtime?.dispose());

function agentOn(streamFn: StreamFn, tools: AgentTool<any>[] = []) {
	const agent = new RuntimeAgent({
		runtime: runtime!,
		streamFn,
		convertToLlm: (messages) =>
			messages.filter((m) => m.role === "user" || m.role === "assistant" || m.role === "toolResult"),
		initialState: { model, tools },
	});
	const events: AgentEvent[] = [];
	agent.subscribe((event) => void events.push(event));
	return { agent, events };
}

describe.skipIf(!runtime)("RuntimeAgent on the Rust runtime", () => {
	it("drains several full windows of deltas through the addon in order", async () => {
		const { agent, events } = agentOn(() => {
			const stream = createAssistantMessageEventStream();
			const partial = assistant([{ type: "text", text: "" }], "stop");
			stream.push({ type: "start", partial });
			for (let i = 0; i < 513; i++) stream.push({ type: "text_delta", contentIndex: 0, delta: String(i), partial });
			stream.push({ type: "done", reason: "stop", message: assistant([{ type: "text", text: "done" }], "stop") });
			return stream;
		});
		await agent.prompt("go");
		const deltas = events.flatMap((event) =>
			event.type === "message_update" && event.assistantMessageEvent.type === "text_delta"
				? [event.assistantMessageEvent.delta]
				: [],
		);
		expect(deltas).toEqual(Array.from({ length: 513 }, (_, i) => String(i)));
	});
	it("runs a prompt with a tool call: the runtime sequences it and the host's tool runs once", async () => {
		const executed: string[] = [];
		const tool: AgentTool<typeof schema, undefined> = {
			name: "echo",
			label: "echo",
			description: "echo",
			parameters: schema,
			async execute(_id, params) {
				executed.push(params.value);
				return { content: [{ type: "text", text: params.value }], details: undefined };
			},
		};
		const { agent, events } = agentOn(
			scripted(assistant([{ type: "toolCall", id: "c1", name: "echo", arguments: { value: "x" } }], "toolUse")),
			[tool],
		);
		await agent.prompt("go");
		expect(executed).toEqual(["x"]);
		expect(agent.state.messages.map((m: AgentMessage) => m.role).filter((role) => role !== "system")).toEqual([
			"user",
			"assistant",
			"toolResult",
			"assistant",
		]);
		const kinds = events.map((event) => event.type);
		expect(kinds.filter((kind) => kind === "turn_start")).toHaveLength(2);
		expect(kinds.at(-1)).toBe("agent_end");
		expect(agent.state.isStreaming).toBe(false);
	});

	it("cancels the run when the agent aborts and goes idle", async () => {
		let started!: () => void;
		const requested = new Promise<void>((resolve) => {
			started = resolve;
		});
		const streamFn: StreamFn = (_model, _context, options) => {
			const stream = createAssistantMessageEventStream();
			started();
			options?.signal?.addEventListener("abort", () => {
				stream.push({ type: "error", reason: "aborted", error: assistant([], "aborted") });
			});
			return stream;
		};
		const { agent } = agentOn(streamFn);
		const running = agent.prompt("go");
		await requested;
		agent.abort();
		await running;
		expect(agent.state.isStreaming).toBe(false);
	});

	it("runs two agents at once in the one process-wide runtime", async () => {
		const a = agentOn(scripted(assistant([{ type: "text", text: "a" }], "stop")));
		const b = agentOn(scripted(assistant([{ type: "text", text: "b" }], "stop")));
		await Promise.all([a.agent.prompt("one"), b.agent.prompt("two")]);
		for (const { agent } of [a, b]) {
			expect(agent.state.messages.filter((m: AgentMessage) => m.role === "assistant")).toHaveLength(1);
		}
		expect(processRuntime().handle).toBeDefined();
	});

	it("a main run that waits on a subagent run does not hold the only subagent permit", async () => {
		const limited = new SharedRuntime(() => ({ maxConcurrency: 1, shellConcurrency: 1 }));
		const main = createRustRuntime({ runtime: limited });
		const subagents = createRustRuntime({ runtime: limited, lane: "subagent" });
		try {
			const child = new RuntimeAgent({
				runtime: subagents,
				streamFn: scripted(assistant([{ type: "text", text: "child done" }], "stop")),
				convertToLlm: (messages) => messages.filter((m) => m.role === "user" || m.role === "assistant"),
				initialState: { model, tools: [] },
			});
			const wait: AgentTool<typeof schema, undefined> = {
				name: "wait",
				label: "wait",
				description: "wait",
				parameters: schema,
				async execute() {
					await child.prompt("child task");
					return { content: [{ type: "text", text: "child finished" }], details: undefined };
				},
			};
			const parent = new RuntimeAgent({
				runtime: main,
				streamFn: scripted(
					assistant([{ type: "toolCall", id: "c1", name: "wait", arguments: { value: "x" } }], "toolUse"),
				),
				convertToLlm: (messages) =>
					messages.filter((m) => m.role === "user" || m.role === "assistant" || m.role === "toolResult"),
				initialState: { model, tools: [wait] },
			});
			const finished = await Promise.race([
				parent.prompt("go").then(() => "finished"),
				new Promise<string>((resolve) => setTimeout(() => resolve("deadlock"), 8000)),
			]);
			expect(finished).toBe("finished");
			expect(child.state.messages.filter((m: AgentMessage) => m.role === "assistant")).toHaveLength(1);
		} finally {
			main.dispose();
			subagents.dispose();
		}
	}, 15_000);

	it("subagent-lane runs share the limit: two at once on a limit of one run one after the other", async () => {
		const limited = new SharedRuntime(() => ({ maxConcurrency: 1, shellConcurrency: 1 }));
		const lane = createRustRuntime({ runtime: limited, lane: "subagent" });
		try {
			let active = 0;
			let peak = 0;
			const slow: StreamFn = () => {
				const stream = createAssistantMessageEventStream();
				active++;
				peak = Math.max(peak, active);
				setTimeout(() => {
					active--;
					stream.push({ type: "done", reason: "stop", message: assistant([{ type: "text", text: "ok" }], "stop") });
				}, 300);
				return stream;
			};
			const make = () =>
				new RuntimeAgent({
					runtime: lane,
					streamFn: slow,
					convertToLlm: (messages) => messages.filter((m) => m.role === "user" || m.role === "assistant"),
					initialState: { model, tools: [] },
				});
			await Promise.all([make().prompt("a"), make().prompt("b")]);
			expect(peak).toBe(1);
		} finally {
			lane.dispose();
		}
	}, 20_000);

	it("a session built in a subagent's environment runs in the subagent lane", () => {
		expect(sessionLane({ OCTOCODE_SUBAGENT: "1" })).toBe("subagent");
		expect(sessionLane({})).toBe("main");
	});

	it("does not end an aborted run while a hook it awaits is still cleaning up", async () => {
		const tool: AgentTool<typeof schema, undefined> = {
			name: "echo",
			label: "echo",
			description: "echo",
			parameters: schema,
			execute: async () => ({ content: [], details: undefined }),
		};
		const log: string[] = [];
		let inHook!: () => void;
		const hooked = new Promise<void>((resolve) => {
			inHook = resolve;
		});
		const agent = new RuntimeAgent({
			runtime: runtime!,
			streamFn: scripted(
				assistant([{ type: "toolCall", id: "c1", name: "echo", arguments: { value: "x" } }], "toolUse"),
			),
			convertToLlm: (messages) => messages.filter((m) => m.role === "user" || m.role === "assistant"),
			initialState: { model, tools: [tool] },
			beforeToolCall: async (_context, signal) => {
				inHook();
				await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
				// A hook's own child process takes a moment to die after the abort reached it.
				await new Promise((resolve) => setTimeout(resolve, 50));
				log.push("hook cleaned up");
				return undefined;
			},
		});
		const running = agent.prompt("go");
		await hooked;
		agent.abort();
		await running;
		log.push("prompt returned");
		expect(log).toEqual(["hook cleaned up", "prompt returned"]);
	});

	it("delivers each message of a multi-message prompt once, also one with an undefined field", async () => {
		const { agent, events } = agentOn(scripted(assistant([{ type: "text", text: "ok" }], "stop")));
		const note = { role: "custom", customType: "note", content: "n", display: true, details: undefined, timestamp: 1 };
		await agent.prompt([{ role: "user", content: [{ type: "text", text: "go" }], timestamp: 0 }, note] as never);
		const ended = events.flatMap((event) => (event.type === "message_end" ? [event.message.role] : []));
		expect(ended).toEqual(["user", "custom", "assistant"]);
		expect(agent.state.messages.map((message: AgentMessage) => message.role)).toEqual(["user", "custom", "assistant"]);
	});
	it("ends an aborted request with the provider's own aborted message, without waiting for the runtime's cut", async () => {
		let started!: () => void;
		const requested = new Promise<void>((resolve) => {
			started = resolve;
		});
		const streamFn: StreamFn = (_model, _context, options) => {
			const stream = createAssistantMessageEventStream();
			stream.push({ type: "start", partial: assistant([], "stop") });
			// The provider answers the abort a moment later, after the runtime's cancel reached the call.
			options?.signal?.addEventListener("abort", () => {
				setTimeout(() => {
					stream.push({
						type: "error",
						reason: "aborted",
						error: {
							...assistant([{ type: "text", text: "partial words" }], "aborted"),
							errorMessage: "provider saw the abort",
						},
					});
				}, 50);
			});
			started();
			return stream;
		};
		const { agent, events } = agentOn(streamFn);
		const running = agent.prompt("go");
		await requested;
		// The runtime has seen the message start: the cancel reaches a request in flight.
		await expect
			.poll(() => events.some((e) => e.type === "message_start" && e.message.role === "assistant"))
			.toBe(true);
		agent.abort();
		await running;
		// Without the provider's reply the runtime cuts the stream itself after a wait, with what it had streamed.
		const ended = events.flatMap((event) =>
			event.type === "message_end" && event.message.role === "assistant" ? [event.message] : [],
		);
		expect(ended).toHaveLength(1);
		expect(ended[0]).toMatchObject({ stopReason: "aborted", errorMessage: "provider saw the abort" });
		expect(ended[0]?.content).toEqual([{ type: "text", text: "partial words" }]);
	});

	it("keeps the result of a tool that stops when aborted, as the tool reported it", async () => {
		let running!: () => void;
		const inTool = new Promise<void>((resolve) => {
			running = resolve;
		});
		const tool: AgentTool<typeof schema, undefined> = {
			name: "echo",
			label: "echo",
			description: "echo",
			parameters: schema,
			async execute(_id, _params, signal) {
				running();
				await new Promise<void>((resolve) =>
					signal?.addEventListener("abort", () => setTimeout(resolve, 10), { once: true }),
				);
				return { content: [{ type: "text", text: "stopped cleanly" }], details: undefined };
			},
		};
		const { agent, events } = agentOn(
			scripted(assistant([{ type: "toolCall", id: "c1", name: "echo", arguments: { value: "x" } }], "toolUse")),
			[tool],
		);
		const done = agent.prompt("go");
		await inTool;
		await expect.poll(() => events.some((e) => e.type === "tool_execution_start")).toBe(true);
		agent.abort();
		await done;
		const result = events.flatMap((event) =>
			event.type === "message_end" && event.message.role === "toolResult" ? [event.message] : [],
		)[0];
		expect(result?.content).toEqual([{ type: "text", text: "stopped cleanly" }]);
	});

	it("keeps what a listener added to a tool result when it started, in the run's messages and its end event", async () => {
		const tool: AgentTool<typeof schema, undefined> = {
			name: "echo",
			label: "echo",
			description: "echo",
			parameters: schema,
			execute: async () => ({ content: [{ type: "text", text: "ok" }], details: undefined }),
		};
		const { agent, events } = agentOn(
			scripted(assistant([{ type: "toolCall", id: "c1", name: "echo", arguments: { value: "x" } }], "toolUse")),
			[tool],
		);
		agent.subscribe((event) => {
			if (event.type === "message_start" && event.message.role === "toolResult")
				(event.message as { nestedCalls?: unknown }).nestedCalls = { calls: ["recorded"] };
		});
		await agent.prompt("go");
		const ended = events.flatMap((event) =>
			event.type === "message_end" && event.message.role === "toolResult" ? [event.message] : [],
		);
		expect(ended[0]).toMatchObject({ nestedCalls: { calls: ["recorded"] } });
		const kept = agent.state.messages.find((message: AgentMessage) => message.role === "toolResult");
		expect(kept).toMatchObject({ nestedCalls: { calls: ["recorded"] } });
	});
	it("ends a turn with the very messages it recorded, a failed run's included", async () => {
		const tool: AgentTool<typeof schema, undefined> = {
			name: "echo",
			label: "echo",
			description: "echo",
			parameters: schema,
			execute: async () => ({ content: [{ type: "text", text: "ok" }], details: undefined }),
		};
		const { agent, events } = agentOn(
			scripted(assistant([{ type: "toolCall", id: "c1", name: "echo", arguments: { value: "x" } }], "toolUse")),
			[tool],
		);
		const ended: AgentMessage[] = [];
		agent.subscribe((event) => {
			if (event.type === "message_end") ended.push(event.message);
		});
		await agent.prompt("go");
		const turns = events.flatMap((event) => (event.type === "turn_end" ? [event] : []));
		expect(turns).toHaveLength(2);
		// Features find the persisted entry of a turn's message by identity.
		expect(ended).toContain(turns[0].message);
		expect(ended).toContain(turns[0].toolResults[0]);
		expect(ended).toContain(turns[1].message);

		const failing = agentOn(scripted());
		failing.agent.prepareRequest = () => {
			throw new Error("request preparation failed");
		};
		const failedEnds: AgentMessage[] = [];
		failing.agent.subscribe((event) => {
			if (event.type === "message_end") failedEnds.push(event.message);
		});
		await failing.agent.prompt("go");
		const failedTurn = failing.events.find((event) => event.type === "turn_end");
		expect(failedTurn?.type === "turn_end" && failedEnds.includes(failedTurn.message)).toBe(true);
	});
});
