import { type AgentMessage, type StreamFn } from "@octocodeai/octocode-agent-core";
import { type AssistantMessage, createAssistantMessageEventStream, type Model } from "@octocodeai/octocode-ai";
import { createRustRuntime, RuntimeAgent } from "../../../src/core/runtime-agent/index.ts";

/** One prompt on the Rust runtime in a process whose only pending work is the run: it must end, not exit early. */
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
const reply: AssistantMessage = {
	role: "assistant",
	content: [{ type: "text", text: "done" }],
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
	stopReason: "stop",
	timestamp: Date.now(),
};
const streamFn: StreamFn = () => {
	const stream = createAssistantMessageEventStream();
	queueMicrotask(() => stream.push({ type: "done", reason: "stop", message: reply }));
	return stream;
};
const runtime = createRustRuntime();
const agent = new RuntimeAgent({
	runtime,
	streamFn,
	convertToLlm: (messages: AgentMessage[]) => messages.filter((m) => m.role === "user" || m.role === "assistant"),
	initialState: { model },
});
await agent.prompt("go");
process.stdout.write(`settled ${agent.state.messages.length}\n`);
runtime.dispose();
