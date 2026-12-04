import { type AgentEvent, type AgentMessage, type AgentTool, type StreamFn } from "@octocodeai/octocode-agent-core";
import { type AssistantMessage, createAssistantMessageEventStream, type Model } from "@octocodeai/octocode-ai";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { RuntimeAgent } from "../../src/core/runtime-agent/index.ts";
import { createInMemorySequencer, type PortCallLog } from "../../../agent/test/utils/runtime-sequencer.ts";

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
const user = (text: string): AgentMessage => ({ role: "user", content: text, timestamp: Date.now() });
const schema = Type.Object({ value: Type.String() });
const call = (id: string, value = id) => ({ type: "toolCall" as const, id, name: "echo", arguments: { value } });

/** A stream function answering each request with the next scripted message. */
function script(...replies: AssistantMessage[]): { streamFn: StreamFn; requests: number } {
	const state = { requests: 0, streamFn: undefined as unknown as StreamFn };
	state.streamFn = () => {
		const reply = replies[state.requests++] ?? assistant([{ type: "text", text: "done" }], "stop");
		const stream = createAssistantMessageEventStream();
		queueMicrotask(() => stream.push({ type: "done", reason: reply.stopReason as "stop" | "toolUse", message: reply }));
		return stream;
	};
	return state;
}

const echo = (executed: string[]): AgentTool<typeof schema, undefined> => ({
	name: "echo",
	label: "echo",
	description: "echo",
	parameters: schema,
	async execute(_id, params) {
		executed.push(params.value);
		return { content: [{ type: "text", text: params.value }], details: undefined };
	},
});

function makeAgent(replies: AssistantMessage[], tools: AgentTool<any>[] = []) {
	const log: PortCallLog[] = [];
	const scripted = script(...replies);
	const agent = new RuntimeAgent({
		runtime: createInMemorySequencer(log),
		streamFn: scripted.streamFn,
		convertToLlm: (messages) =>
			messages.filter((m) => m.role === "user" || m.role === "assistant" || m.role === "toolResult"),
		initialState: { model, tools },
	});
	const events: AgentEvent[] = [];
	agent.subscribe((event) => void events.push(event));
	return { agent, log, events, scripted };
}

const ports = (log: PortCallLog[]) =>
	log.map((entry) =>
		entry.port === "event" ? `event:${(entry.request as { event: AgentEvent }).event.type}` : entry.port,
	);

describe("RuntimeAgent", () => {
	it("serves a prompt with one tool call through the ports in the loop's order", async () => {
		const executed: string[] = [];
		const { agent, log } = makeAgent([assistant([call("c1")], "toolUse")], [echo(executed)]);
		await agent.prompt("go");
		expect(executed).toEqual(["c1"]);
		const calls = ports(log).filter((name) => !name.startsWith("event:message_update"));
		expect(calls.filter((name) => !name.startsWith("event:"))).toEqual([
			"turn.begin",
			"model.stream",
			"tool.prepare",
			"tool.execute",
			"turn.finish",
			"turn.poll",
			"turn.prepare",
			"turn.begin",
			"model.stream",
			"turn.finish",
			"turn.poll",
		]);
		// `turn_end` reaches the listeners before the poll, and a later turn starts after it was prepared.
		const all = ports(log);
		expect(all.indexOf("event:turn_end")).toBeLessThan(all.indexOf("turn.poll"));
		expect(all.indexOf("turn.prepare")).toBeLessThan(all.lastIndexOf("event:turn_start"));
		expect(all.lastIndexOf("event:turn_start")).toBeLessThan(all.lastIndexOf("turn.begin"));
		const order = calls.filter(
			(name) => name.startsWith("event:tool_execution") || name === "event:turn_end" || name === "event:agent_end",
		);
		expect(order).toEqual([
			"event:tool_execution_start",
			"event:tool_execution_end",
			"event:turn_end",
			"event:turn_end",
			"event:agent_end",
		]);
	});

	it("keeps the host's own message objects in the agent's state", async () => {
		const { agent, events } = makeAgent([assistant([{ type: "text", text: "hi" }], "stop")]);
		const prompt = user("hello");
		await agent.prompt(prompt);
		const messages = agent.state.messages;
		expect(messages[0]).toBe(prompt);
		const ended = events.find((event) => event.type === "message_end" && event.message.role === "assistant");
		expect(ended && "message" in ended && messages.includes(ended.message)).toBe(true);
		const agentEnd = events.at(-1);
		expect(agentEnd?.type === "agent_end" && agentEnd.messages[0]).toBe(prompt);
		expect(agent.state.isStreaming).toBe(false);
	});

	it("takes a steering message queued during a run at the next turn, and follow-ups only once the run would stop", async () => {
		const executed: string[] = [];
		const { agent, scripted } = makeAgent([assistant([call("c1")], "toolUse")], [echo(executed)]);
		const steer = user("steer");
		const follow = user("follow");
		agent.followUp(follow);
		agent.subscribe((event) => {
			if (event.type === "tool_execution_start") agent.steer(steer);
		});
		await agent.prompt("go");
		// Steering joined the turn after the tool batch; the follow-up waited until nothing else was left.
		const text = (message: AgentMessage) => JSON.stringify((message as { content: unknown }).content);
		const roles = agent.state.messages
			.filter((message) => message.role !== "system")
			.map((message) =>
				message.role === "user" ? (text(message).match(/go|steer|follow/)?.[0] ?? "?") : message.role,
			);
		expect(roles).toEqual(["go", "assistant", "toolResult", "steer", "assistant", "follow", "assistant"]);
		expect(scripted.requests).toBe(3);
		expect(agent.hasQueuedMessages()).toBe(false);
	});

	it("delivers turn_end to listeners before the steering and follow-up polls, once", async () => {
		const { agent, scripted, events } = makeAgent([
			assistant([{ type: "text", text: "a" }], "stop"),
			assistant([{ type: "text", text: "b" }], "stop"),
		]);
		const follow = user("follow");
		const queuedAtTurnEnd: boolean[] = [];
		let steered = false;
		agent.followUp(follow);
		agent.subscribe((event) => {
			if (event.type !== "turn_end") return;
			queuedAtTurnEnd.push(agent.hasQueuedMessage(follow));
			if (!steered) {
				steered = true;
				agent.steer(user("steer"));
			}
		});
		await agent.prompt("go");
		// The follow-up was still queued when the first turn_end ran, and the steering a listener queued there was taken.
		expect(queuedAtTurnEnd[0]).toBe(true);
		expect(scripted.requests).toBeGreaterThanOrEqual(2);
		expect(agent.hasQueuedMessages()).toBe(false);
		// Each turn ends once for the listeners.
		expect(events.filter((event) => event.type === "turn_end").length).toBe(scripted.requests);
	});

	it("runs a shared tool resolved on demand alongside its sibling calls", async () => {
		let running = 0;
		let peak = 0;
		const lazy: AgentTool<typeof schema, undefined> = {
			name: "echo",
			label: "echo",
			description: "echo",
			parameters: schema,
			concurrency: "shared",
			async execute(_id, params) {
				peak = Math.max(peak, ++running);
				await new Promise((resolve) => setTimeout(resolve, 20));
				running--;
				return { content: [{ type: "text", text: params.value }], details: undefined };
			},
		};
		const { agent } = makeAgent([assistant([call("a"), call("b")], "toolUse")]);
		agent.resolveUndeclaredTool = (name) => (name === "echo" ? lazy : undefined);
		await agent.prompt("go");
		expect(peak).toBe(2);
	});

	it("shows a committed input message to listeners while the input hook still runs, once", async () => {
		const { agent, events } = makeAgent([assistant([{ type: "text", text: "a" }], "stop")]);
		const seen: number[] = [];
		const first = user("first");
		agent.prepareInput = async (batch, signal, commit) => {
			if (batch.kind !== "initial") return { messages: batch.messages };
			await commit([first], signal);
			seen.push(events.filter((event) => event.type === "message_end" && event.message === first).length);
			return { messages: [] };
		};
		await agent.prompt(first);
		expect(seen).toEqual([1]);
		expect(events.filter((event) => event.type === "message_end" && event.message === first).length).toBe(1);
	});

	it("ends a failed run as the agent does and goes idle", async () => {
		const log: PortCallLog[] = [];
		const agent = new RuntimeAgent({
			runtime: createInMemorySequencer(log),
			streamFn: () => {
				throw new Error("provider exploded");
			},
			convertToLlm: (messages) => messages as never,
			initialState: { model },
		});
		await agent.prompt("go");
		expect(agent.state.isStreaming).toBe(false);
		expect(agent.state.errorMessage).toBe("provider exploded");
		const last = agent.state.messages.at(-1);
		expect(last?.role === "assistant" && last.stopReason).toBe("error");
	});

	it("aborts a running tool through the run's signal and records every call", async () => {
		let started: () => void = () => {};
		const running = new Promise<void>((resolve) => (started = resolve));
		const slow: AgentTool<typeof schema, undefined> = {
			...echo([]),
			async execute(_id, _params, signal) {
				started();
				await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
				throw new Error("stopped");
			},
		};
		const { agent } = makeAgent([assistant([call("a"), call("b")], "toolUse")], [slow]);
		const done = agent.prompt("go");
		await running;
		agent.abort();
		await done;
		const results = agent.state.messages.filter((message) => message.role === "toolResult");
		expect(results.map((result) => result.toolCallId)).toEqual(["a", "b"]);
		expect(results.every((result) => result.isError)).toBe(true);
		expect(agent.state.isStreaming).toBe(false);
		const last = agent.state.messages.at(-1);
		expect(last?.role === "assistant" && last.stopReason).toBe("aborted");
	});

	it("refuses a second prompt while a run is active and needs a runtime", async () => {
		const { agent } = makeAgent([assistant([{ type: "text", text: "x" }], "stop")]);
		const first = agent.prompt("one");
		await expect(agent.prompt("two")).rejects.toThrow(/already processing/);
		await first;
		expect(() => new RuntimeAgent({ streamFn: (() => undefined) as never } as never)).toThrow(/runtime/);
	});

	it("ends the run without a failure when the input refresh before a request stops it", async () => {
		const { agent, events } = makeAgent([assistant([{ type: "text", text: "never" }], "stop")]);
		agent.prepareRequest = () => ({ refreshInput: true });
		agent.steer(user("queued"));
		agent.prepareInput = async (batch, _signal, commit) => {
			if (batch.kind === "steer") {
				// The first batch (the queued steer at the run start) goes through; the refresh stops the run.
				await commit(batch.messages);
				return { messages: [] };
			}
			await commit(batch.messages);
			return { messages: [], stop: true };
		};
		await agent.prompt("go");
		expect(events.at(-1)?.type).toBe("agent_end");
		expect(events.filter((event) => event.type === "agent_end").length).toBe(1);
		expect(agent.state.errorMessage).toBeUndefined();
	});
});
