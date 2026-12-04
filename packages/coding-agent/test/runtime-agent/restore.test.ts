import { type AgentEvent, type AgentMessage, type AgentTool, type StreamFn } from "@octocodeai/octocode-agent-core";
import { type AssistantMessage, createAssistantMessageEventStream, type Model } from "@octocodeai/octocode-ai";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { type AgentRuntime, RuntimeAgent } from "../../src/core/runtime-agent/index.ts";
import { createInMemorySequencer } from "../../../agent/test/utils/runtime-sequencer.ts";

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
const reply = (text: string): AssistantMessage => ({
	role: "assistant",
	content: [{ type: "text", text }],
	api: "openai-responses",
	provider: "openai",
	model: "mock",
	usage,
	stopReason: "stop",
	timestamp: Date.now(),
});
const user = (text: string): AgentMessage => ({ role: "user", content: text, timestamp: Date.now() });
const streamFn: StreamFn = () => {
	const stream = createAssistantMessageEventStream();
	const message = reply("ok");
	queueMicrotask(() => stream.push({ type: "done", reason: "stop", message }));
	return stream;
};

class Probe extends RuntimeAgent {
	/** What is queued now, drained (steering and follow-ups). */
	take() {
		this.steeringMode = "all";
		this.followUpMode = "all";
		return { steering: this.steeringQueue.drain(), followUps: this.followUpQueue.drain() };
	}
}

function agentOn(runtime: AgentRuntime) {
	const agent = new Probe({
		runtime,
		streamFn,
		convertToLlm: (messages) => messages.filter((m) => m.role === "user" || m.role === "assistant"),
		initialState: { model },
	});
	const events: AgentEvent[] = [];
	agent.subscribe((event) => void events.push(event));
	return { agent, events };
}

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value));

describe("RuntimeAgent input the run never committed", () => {
	it("puts steering the host drained at a poll back in the queue when the run ends before the next turn begins", async () => {
		const inner = createInMemorySequencer();
		const runtime: AgentRuntime = {
			run: (spec, handlers, signal) =>
				inner.run(
					spec,
					{
						...handlers,
						"turn.prepare": async () => {
							throw new Error("the runtime ended the run");
						},
					},
					signal,
				),
		};
		const { agent } = agentOn(runtime);
		const steer = user("steer text");
		let steered = false;
		agent.subscribe((event) => {
			if (event.type !== "turn_end" || steered) return;
			steered = true;
			agent.steer(steer);
		});
		await agent.prompt("go");
		expect(agent.state.errorMessage).toBe("the runtime ended the run");
		// The poll drained it from the queue and the run ended before committing it: it is queued again, as the same object.
		const { steering } = agent.take();
		expect(steering).toHaveLength(1);
		expect(steering[0]).toBe(steer);
	});

	it("reads unreadSteering and unreadFollowUps off agent_end and queues them again, counting a message the host also holds once", async () => {
		const inner = createInMemorySequencer();
		const lost = user("lost steering");
		const late = user("late follow-up");
		const heldByHost = user("held steering");
		const runtime: AgentRuntime = {
			run: (spec, handlers, signal) =>
				inner.run(
					spec,
					{
						...handlers,
						// The run ends between the poll and the next `turn.begin`; the runtime reports what it never read.
						"turn.prepare": async (_request, context) => {
							const unread = {
								type: "agent_end",
								messages: [],
								unreadSteering: [copy(lost), copy(heldByHost)],
								unreadFollowUps: [copy(late)],
							};
							await handlers.event({ event: unread, ack: true }, context);
							throw new Error("the runtime ended the run");
						},
					},
					signal,
				),
		};
		const { agent } = agentOn(runtime);
		agent.subscribe((event) => {
			if (event.type === "turn_end" && !agent.hasQueuedMessage(heldByHost)) agent.steer(heldByHost);
		});
		await agent.prompt("go");
		const { steering, followUps } = agent.take();
		expect(steering.map((m) => (m as { content: string }).content).sort()).toEqual(["held steering", "lost steering"]);
		expect(steering).toContain(heldByHost);
		expect(followUps.map((m) => (m as { content: string }).content)).toEqual(["late follow-up"]);
	});

	it("commits the runtime's own batch with the kind the runtime reports, not the kind the host last polled", async () => {
		const inner = createInMemorySequencer();
		const own = user("runtime follow-up");
		const runtime: AgentRuntime = {
			run: (spec, handlers, signal) =>
				inner.run(
					spec,
					{
						...handlers,
						"turn.prepare": (request, context) =>
							handlers["turn.prepare"]({ ...request, pendingInput: [copy(own)], kind: "followUp" }, context),
					},
					signal,
				),
		};
		let replies = 0;
		const toolStream: StreamFn = () => {
			const stream = createAssistantMessageEventStream();
			const message: AssistantMessage =
				replies++ === 0
					? {
							...reply(""),
							content: [{ type: "toolCall", id: "c1", name: "noop", arguments: {} }],
							stopReason: "toolUse",
						}
					: reply("ok");
			queueMicrotask(() => stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message }));
			return stream;
		};
		const noop: AgentTool<ReturnType<typeof Type.Object>, undefined> = {
			name: "noop",
			label: "noop",
			description: "noop",
			parameters: Type.Object({}),
			async execute() {
				return { content: [{ type: "text", text: "ok" }], details: undefined };
			},
		};
		const agent = new Probe({
			runtime,
			streamFn: toolStream,
			convertToLlm: (messages) =>
				messages.filter((m) => m.role === "user" || m.role === "assistant" || m.role === "toolResult"),
			initialState: { model, tools: [noop] },
		});
		const kinds: string[] = [];
		agent.onInputSelected = (batch) => void kinds.push(batch.kind);
		await agent.prompt("go");
		expect(kinds).toContain("followUp");
	});

	it("leaves nothing queued after a run that committed everything", async () => {
		const { agent } = agentOn(createInMemorySequencer());
		await agent.prompt("go");
		expect(agent.take()).toEqual({ steering: [], followUps: [] });
	});
});
