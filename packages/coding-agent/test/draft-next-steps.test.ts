import { fauxAssistantMessage } from "@octocodeai/octocode-ai";
import { createUsage } from "@octocodeai/octocode-ai/utils/assistant-message";
import { afterEach, expect, it, vi } from "vitest";
import { draftNextSteps } from "../src/core/runtime-agent/draft-next-steps.ts";
import { createHarness, type Harness } from "./suite/harness.ts";

const steps = ["Design schema", "Test retries", "Audit permissions"].map((label) => ({
	label,
	prompt: `Help me with ${label}.`,
	reason: `The receiver still needs ${label}.`,
}));
const raw = JSON.stringify(steps);
const question = "Design a webhook receiver";
const answer = "Use a durable inbox.";
let harness: Harness;
afterEach(() => {
	vi.restoreAllMocks();
	harness?.cleanup();
});

async function setup(api: string = "openai-completions") {
	harness = await createHarness();
	const { session } = harness;
	session.agent.state.model = { ...harness.getModel(), api };
	const complete = vi.spyOn(session.modelRuntime, "completeSimple");
	const controller = new AbortController();
	const run = (q = question, a = answer) => draftNextSteps(session, q, a, controller.signal);
	return { session, complete, controller, run };
}

it.each(["openai-completions", "anthropic-messages"])(
	"uses one authenticated %s request with no tools or previous messages and persists only usage",
	async (api) => {
		const { session, run, complete } = await setup();
		const provider = "draft-fixture";
		const baseUrl = "http://127.0.0.1:9/v1";
		const model = {
			...harness.getModel(),
			provider,
			api,
			baseUrl,
			contextWindow: 32000,
			maxTokens: 4096,
		};
		session.modelRuntime.registerProvider(provider, {
			baseUrl,
			apiKey: "fixture-key",
			api: model.api,
			models: [model],
		});
		session.agent.state.model = model;
		session.agent.state.messages = [{ role: "user", content: "old private message", timestamp: 0 }];
		const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
			if (api === "anthropic-messages") {
				const frames = [
					{
						type: "message_start",
						message: {
							id: "msg",
							role: "assistant",
							type: "message",
							model: model.id,
							content: [],
							usage: { input_tokens: 13, output_tokens: 0 },
						},
					},
					{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
					{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: raw } },
					{ type: "content_block_stop", index: 0 },
					{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 21 } },
					{ type: "message_stop" },
				];
				return new Response(
					frames.map((frame) => "event: " + frame.type + "\ndata: " + JSON.stringify(frame) + "\n\n").join(""),
					{ headers: { "content-type": "text/event-stream" } },
				);
			}
			const chunk = {
				id: "id",
				object: "chat.completion.chunk",
				created: 0,
				model: model.id,
				choices: [{ index: 0, delta: { role: "assistant", content: raw }, finish_reason: "stop" }],
				usage: { prompt_tokens: 13, completion_tokens: 21, total_tokens: 34 },
			};
			return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		});
		const before = session.sessionManager.getEntries().length;
		expect(await run()).toEqual(steps);
		expect(complete).toHaveBeenCalledTimes(1);
		expect(fetch).toHaveBeenCalledTimes(1);
		const init = fetch.mock.calls[0][1]!;
		const headers = new Headers(init.headers);
		const body = JSON.parse(String(init.body));
		expect(body.tools).toBeUndefined();
		if (api === "anthropic-messages") {
			expect(headers.get("x-api-key")).toBe("fixture-key");
			expect(body.system).toMatchObject([{ text: expect.stringContaining("JSON") }]);
			expect(body.messages).toEqual([
				{ role: "user", content: [{ type: "text", text: JSON.stringify({ question, answer }) }] },
			]);
		} else {
			expect(headers.get("authorization")).toBe("Bearer fixture-key");
			expect(body.messages).toEqual([
				{ role: "system", content: expect.stringContaining("JSON") },
				{ role: "user", content: JSON.stringify({ question, answer }) },
			]);
		}
		expect(complete.mock.calls[0][0]).toBe(model);
		expect(complete.mock.calls[0][2]).toMatchObject({
			maxRetries: 0,
			cacheRetention: "none",
			maxTokens: 768,
			requestPriority: "background",
			backgroundWaitMs: 6_500,
		});
		expect(complete.mock.calls[0][2]?.reasoning).toBeUndefined();
		expect(session.sessionManager.getEntries().slice(before)).toMatchObject([
			{ type: "usage", kind: "next_steps", provider, usage: { totalTokens: 34 } },
		]);
		expect(JSON.stringify(session.sessionManager.getEntries())).not.toContain(steps[0].label);
		expect(session.messages).toHaveLength(1);
	},
);

it("bounds and redacts the isolated exchange, and refuses any credential resend", async () => {
	const { complete, run, session } = await setup("anthropic-messages");
	complete.mockResolvedValue(fauxAssistantMessage(raw));
	const secret = "sk-abcdefghijklmnopqrstuvwxyz";
	expect(await run(secret + " " + "q".repeat(9000), "a".repeat(15000) + " " + secret)).toEqual(steps);
	const [model, context, options] = complete.mock.calls[0];
	expect(model).toBe(session.model);
	expect(JSON.stringify(context)).not.toContain(secret);
	expect(JSON.stringify(context.messages).length).toBeLessThan(12200);
	expect(context.tools).toEqual([]);
	expect(options?.nextSteps).toBeUndefined();
	expect(options?.onProviderStreamEvent).toBeUndefined();
	options?.onPayload?.({}, model);
	expect(() => options?.onPayload?.({}, model)).toThrow();
});

it("rejects a whole malformed, unsafe or duplicate set without repairing it", async () => {
	const { run, complete } = await setup();
	const invalid = [
		"[]",
		"{}",
		"broken",
		raw + " trailing",
		" ".repeat(8192) + raw,
		JSON.stringify(steps.slice(0, 2)),
		JSON.stringify([...steps, ...steps]),
		...[
			{ label: "test   RETRIES" },
			{ prompt: "HELP ME with\u00a0Test retries." },
			{ reason: "padded " },
			{ reason: "bad\u202e" },
			{ label: "x".repeat(41) },
			{ reason: "r".repeat(141) },
			{ label: "" },
			{ execute: true },
			{ reason: "sk-abcdefghijklmnopqrstuvwxyz" },
			...["!pwd", "/help", "try @file", "use $skill", "read .\\file", "a\nb", "p".repeat(241)].map((prompt) => ({
				prompt,
			})),
		].map((bad) => JSON.stringify([{ ...steps[0], ...bad }, ...steps.slice(1)])),
	];
	for (const text of invalid) {
		complete.mockResolvedValueOnce(fauxAssistantMessage(text));
		expect(await run(), text).toBeUndefined();
	}
	expect(complete).toHaveBeenCalledTimes(invalid.length);
});

it("ignores failed, truncated, mixed and rejected replies without retrying", async () => {
	const { run, complete } = await setup();
	for (const stopReason of ["error", "aborted", "length", "toolUse"] as const) {
		complete.mockResolvedValueOnce(fauxAssistantMessage(raw, { stopReason }));
		expect(await run()).toBeUndefined();
	}
	const mixed = fauxAssistantMessage(raw);
	mixed.content.push({ type: "toolCall", id: "1", name: "execute", arguments: {} });
	complete.mockResolvedValueOnce(mixed);
	expect(await run()).toBeUndefined();
	complete.mockRejectedValueOnce(new Error("private payload"));
	expect(await run()).toBeUndefined();
	expect(complete).toHaveBeenCalledTimes(6);
});

it("does not call for an unsupported model, blank exchange or pre-aborted request", async () => {
	const { run, session, controller, complete } = await setup("unsupported");
	expect(await run()).toBeUndefined();
	session.agent.state.model = { ...harness.getModel(), api: "openai-completions" };
	expect(await run(" ")).toBeUndefined();
	expect(await run(question, "")).toBeUndefined();
	controller.abort();
	expect(await run()).toBeUndefined();
	expect(complete).not.toHaveBeenCalled();
});

it("drops late drafts but records provider usage when the terminal has moved on", async () => {
	const { run, controller, session, complete } = await setup();
	complete.mockResolvedValue({ ...fauxAssistantMessage(raw), usage: createUsage({ input: 4, output: 7 }) });
	const pending = run();
	controller.abort();
	expect(await pending).toBeUndefined();
	expect(complete.mock.calls[0][2]?.signal).toBe(controller.signal);
	expect(session.sessionManager.getEntries().at(-1)).toMatchObject({
		type: "usage",
		kind: "next_steps",
		usage: { totalTokens: 11 },
	});
});
