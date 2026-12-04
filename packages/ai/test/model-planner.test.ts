import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { stream, streamSimple } from "../src/api/anthropic-messages.ts";
import { getModelPlanner, ModelPlannerMissingError, setModelPlanner } from "../src/model-planner.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import type { TranscriptContext } from "../src/types.ts";

const model = getBuiltinModel("anthropic", "claude-haiku-4-5");
const context = { messages: [{ role: "user", content: "hi", timestamp: 1 }] } as TranscriptContext;

describe("an Anthropic request needs a registered model planner", () => {
	const registered = getModelPlanner();
	beforeEach(() => setModelPlanner(undefined));
	afterEach(() => setModelPlanner(registered));

	it("streamSimple refuses before anything is sent, naming the missing planner", async () => {
		let sent = 0;
		const fetch = (async () => {
			sent++;
			return new Response("{}", { status: 400 });
		}) as typeof globalThis.fetch;
		expect(() => streamSimple(model, context, { apiKey: "k", fetch, reasoning: "high" })).toThrow(
			ModelPlannerMissingError,
		);
		expect(sent).toBe(0);
	});

	it("stream ends in an error event that names the missing planner, and sends nothing", async () => {
		let sent = 0;
		const fetch = (async () => {
			sent++;
			return new Response("{}", { status: 400 });
		}) as typeof globalThis.fetch;
		const result = await stream(model, context, { apiKey: "k", fetch, maxRetries: 0 }).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toMatch(/No model planner is registered/);
		expect(sent).toBe(0);
	});
});

describe.each([
	["openai-responses", () => getBuiltinModel("openai", "gpt-5"), () => import("../src/api/openai-responses.ts")],
	[
		"openai-completions",
		() => getBuiltinModel("openrouter", "google/gemini-3.8-flash"),
		() => import("../src/api/openai-completions.ts"),
	],
] as const)("an OpenAI %s request needs a registered model planner", (_api, getModel, load) => {
	const registered = getModelPlanner();
	beforeEach(() => setModelPlanner(undefined));
	afterEach(() => setModelPlanner(registered));

	it("ends in an error event that names the missing planner, and sends nothing", async () => {
		const { stream: send } = await load();
		let sent = 0;
		const fetch = (async () => {
			sent++;
			return new Response("{}", { status: 400 });
		}) as typeof globalThis.fetch;
		const result = await send(getModel() as never, context, { apiKey: "sk-k", fetch, maxRetries: 0 }).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toMatch(/No model planner is registered/);
		expect(sent).toBe(0);
	});
});

describe.each([
	[
		"bedrock-converse-stream",
		() => getBuiltinModel("amazon-bedrock", "us.anthropic.claude-opus-4-8"),
		() => import("../src/api/bedrock-converse-stream.ts"),
	],
	[
		"google-generative-ai",
		() => getBuiltinModel("google", "gemini-2.5-pro"),
		() => import("../src/api/google-generative-ai.ts"),
	],
	[
		"google-vertex",
		() => getBuiltinModel("google-vertex", "gemini-2.5-pro"),
		() => import("../src/api/google-vertex.ts"),
	],
] as const)("a %s request needs a registered model planner", (_api, getModel, load) => {
	const registered = getModelPlanner();
	beforeEach(() => setModelPlanner(undefined));
	afterEach(() => setModelPlanner(registered));

	it.each(["stream", "streamSimple"] as const)(
		"%s ends in an error event that names the missing planner, and sends nothing",
		async (entry) => {
			const api = await load();
			let sent = 0;
			const count = () => {
				sent++;
			};
			const fetch = (async () => {
				count();
				return new Response("{}", { status: 400 });
			}) as typeof globalThis.fetch;
			const options = { apiKey: "k", fetch, maxRetries: 0, onPayload: count, reasoning: "high" as const };
			const result = await api[entry](getModel() as never, context, options).result();
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toMatch(/No model planner is registered/);
			expect(sent).toBe(0);
		},
	);
});
