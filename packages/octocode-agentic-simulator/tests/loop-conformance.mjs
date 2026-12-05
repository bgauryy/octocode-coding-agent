import assert from "node:assert/strict";
import { test } from "node:test";
import { assertCompletedRuns } from "./fixtures/lifecycle.mjs";

await import("../../coding-agent/scripts/source-resolver.ts");
const { RuntimeAgent, createRustRuntime } = await import("../../coding-agent/src/core/runtime-agent/index.ts");
const { createAssistantMessageEventStream } = await import("../../ai/src/index.ts");
const { registerRustModelPlanner } = await import("../../coding-agent/src/core/rust-core/model-planner.ts");
registerRustModelPlanner();

const model = {
	id: "scripted",
	name: "Scripted",
	api: "openai-responses",
	provider: "fixture",
	baseUrl: "http://127.0.0.1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 2048,
};
const call = { type: "toolCall", id: "call-1", name: "work", arguments: {} };
const user = (content) => ({ role: "user", content, timestamp: Date.now() });
const result = { content: [{ type: "text", text: "WORK-DONE" }], details: undefined };

function fixture(t, options = {}) {
	const runtime = createRustRuntime();
	const requests = [];
	const events = [];
	const listenerErrors = [];
	const agent = new RuntimeAgent({
		runtime,
		initialState: {
			model,
			tools: [
				{
					name: "work",
					label: "Work",
					description: "Fixture work",
					parameters: { type: "object", properties: {} },
					execute: options.execute ?? (async () => result),
				},
			],
		},
		beforeToolCall: options.beforeToolCall,
		onListenerError: (message) => listenerErrors.push(message),
		streamFn: (_model, context) => {
			requests.push(structuredClone(context.messages));
			const content = requests.length === 1 ? [call] : [{ type: "text", text: "DONE" }];
			const stopReason = requests.length === 1 ? "toolUse" : "stop";
			const message = {
				role: "assistant",
				content,
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason,
				timestamp: Date.now(),
			};
			const stream = createAssistantMessageEventStream();
			queueMicrotask(() => stream.push({ type: "done", reason: stopReason, message }));
			return stream;
		},
	});
	agent.subscribe((event) => {
		events.push(event);
	});
	t.after(async () => {
		agent.abort();
		try {
			await agent.waitForIdle();
		} finally {
			runtime.dispose();
		}
	});
	return { agent, runtime, events, requests, listenerErrors };
}

async function reached(gate, running) {
	await Promise.race([
		gate.promise,
		running.then(() => {
			throw new Error("Run ended before reaching the observation gate");
		}),
	]);
}

void test(
	"Rust loop starts a replacement pool immediately after its last user releases it",
	{ timeout: 15000 },
	async (t) => {
		const first = fixture(t);
		await first.agent.prompt("First pool");
		assert.equal(first.agent.state.errorMessage, undefined);
		assertCompletedRuns(first.events, 1);
		first.runtime.dispose();
		const next = fixture(t);
		await next.agent.prompt("Replacement pool");
		assert.equal(next.agent.state.errorMessage, undefined);
		assert.equal(next.requests.length, 2);
		assertCompletedRuns(next.events, 1);
	},
);

void test(
	"Rust loop cancels pending permission, executes nothing and accepts the next prompt",
	{ timeout: 15000 },
	async (t) => {
		const entered = Promise.withResolvers();
		let executions = 0;
		let signal;
		const { agent, events, requests } = fixture(t, {
			beforeToolCall: async (_call, currentSignal) => {
				signal = currentSignal;
				entered.resolve();
				if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
			},
			execute: async () => {
				executions++;
				return result;
			},
		});
		const running = agent.prompt("Begin work");
		await reached(entered, running);
		agent.abort();
		await running;
		assert.equal(signal.aborted, true);
		assert.equal(executions, 0);
		assert.equal(requests.length, 1);
		assert.equal(agent.state.isStreaming, false);
		assert.equal(agent.state.messages.at(-1).stopReason, "aborted");
		assertCompletedRuns(events, 1);
		await agent.prompt("Recover");
		assert.equal(requests.length, 2);
		assertCompletedRuns(events, 2);
	},
);

void test(
	"Rust loop delivers steering and follow-up exactly once across a busy tool",
	{ timeout: 15000 },
	async (t) => {
		const entered = Promise.withResolvers();
		const release = Promise.withResolvers();
		// Release even when an assertion fails, before the fixture waits for idle.
		t.after(() => release.resolve());
		const { agent, events, requests } = fixture(t, {
			execute: async () => {
				entered.resolve();
				await release.promise;
				return result;
			},
		});
		const running = agent.prompt("Begin work");
		await reached(entered, running);
		agent.steer(user("STEERING-INPUT"));
		agent.followUp(user("FOLLOW-UP-INPUT"));
		release.resolve();
		await running;
		const inputs = (messages) =>
			messages
				.filter((message) => message.role === "user")
				.map((message) =>
					typeof message.content === "string" ? message.content : message.content.map((block) => block.text).join(""),
				);
		assert.equal(agent.state.errorMessage, undefined);
		assert.equal(requests.length, 3);
		assert.deepEqual(inputs(requests[1]), ["Begin work", "STEERING-INPUT"]);
		assert.deepEqual(inputs(requests[2]), ["Begin work", "STEERING-INPUT", "FOLLOW-UP-INPUT"]);
		assert.deepEqual(inputs(agent.state.messages), ["Begin work", "STEERING-INPUT", "FOLLOW-UP-INPUT"]);
		assert.equal(agent.hasQueuedMessages(), false);
		assertCompletedRuns(events, 1);
	},
);

for (const failingEvent of ["tool_execution_end", "agent_end"]) {
	void test(
		`Rust loop preserves ${failingEvent} listener failure and emits one terminal event`,
		{ timeout: 15000 },
		async (t) => {
			const { agent, events, listenerErrors } = fixture(t);
			const failure = new Error(`Listener rejected ${failingEvent}`);
			let failed = false;
			const unsubscribe = agent.subscribe((event) => {
				if (event.type === failingEvent && !failed) {
					failed = true;
					throw failure;
				}
			});
			await agent.prompt("Begin work");
			assert.equal(agent.state.errorMessage, failure.message);
			assert.deepEqual(listenerErrors, [`Agent event listener error (${failingEvent}): ${String(failure)}`]);
			assert.equal(agent.state.isStreaming, false);
			assertCompletedRuns(events, 1);
			unsubscribe();
			await agent.prompt("Recover");
			assertCompletedRuns(events, 2);
		},
	);
}
