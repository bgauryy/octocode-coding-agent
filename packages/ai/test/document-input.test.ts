import { describe, expect, it } from "vitest";
import { stream as streamAnthropic } from "../src/api/anthropic-messages.ts";
import { stream as streamBedrock } from "../src/api/bedrock-converse-stream.ts";
import { stream as streamGoogle } from "../src/api/google-generative-ai.ts";
import { stream as streamCompletions } from "../src/api/openai-completions.ts";
import { stream as streamResponses } from "../src/api/openai-responses.ts";
import type { Api, Model, TranscriptContext } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const PDF = Buffer.from("%PDF-1.4 fixture").toString("base64");
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

function context(): TranscriptContext {
	return normalizeContext({
		messages: [
			{
				role: "user",
				content: [
					{ type: "text", text: "Summarize" },
					{ type: "document", data: PDF, mimeType: "application/pdf", name: "spec.pdf" },
				],
				timestamp: 0,
			},
		],
	});
}

function model<TApi extends Api>(api: TApi, provider: string, id: string, extra: Partial<Model<TApi>> = {}) {
	return {
		id,
		name: id,
		api,
		provider,
		baseUrl: "http://127.0.0.1:9",
		reasoning: false,
		input: ["text", "image"],
		cost,
		contextWindow: 100000,
		maxTokens: 1024,
		...extra,
	} as Model<TApi>;
}

/** Runs one request through the real adapter and returns the JSON body it sent (or the stream error). */
async function wire(run: (fetch: typeof globalThis.fetch) => { result(): Promise<{ errorMessage?: string }> }) {
	let body: unknown;
	const result = await run(async (_input: RequestInfo | URL, init?: RequestInit) => {
		body = JSON.parse(String(init?.body));
		throw new Error("captured");
	}).result();
	return { body, error: result.errorMessage };
}

describe("document input on the wire", () => {
	it("Anthropic sends a document block", async () => {
		const { body } = await wire((fetch) =>
			streamAnthropic(model("anthropic-messages", "anthropic", "claude-sonnet-4-5"), context(), {
				apiKey: "k",
				fetch,
			}),
		);
		const content = (body as { messages: Array<{ content: Array<Record<string, unknown>> }> }).messages[0].content;
		expect(content).toContainEqual(
			expect.objectContaining({
				type: "document",
				source: { type: "base64", media_type: "application/pdf", data: PDF },
			}),
		);
	});

	it("OpenAI Responses sends an input_file", async () => {
		const { body } = await wire((fetch) =>
			streamResponses(model("openai-responses", "openai", "gpt-5"), context(), { apiKey: "k", fetch }),
		);
		const content = (body as { input: Array<{ content: Array<Record<string, unknown>> }> }).input[0].content;
		expect(content).toContainEqual(
			expect.objectContaining({ type: "input_file", file_data: `data:application/pdf;base64,${PDF}` }),
		);
	});

	it("Gemini sends inlineData", async () => {
		const { body } = await wire((fetch) =>
			streamGoogle(model("google-generative-ai", "google", "gemini-2.5-flash"), context(), { apiKey: "k", fetch }),
		);
		const parts = (body as { contents: Array<{ parts: Array<Record<string, unknown>> }> }).contents[0].parts;
		expect(parts).toContainEqual({ inlineData: { mimeType: "application/pdf", data: PDF } });
	});

	it("Bedrock sends a document block", async () => {
		const { body } = await wire((fetch) =>
			streamBedrock(
				model("bedrock-converse-stream", "amazon-bedrock", "us.anthropic.claude-sonnet-4-5-20250929-v1:0", {
					baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
				}),
				context(),
				{ apiKey: "k", env: {}, fetch, cacheRetention: "none" },
			),
		);
		const content = (body as { messages: Array<{ content: Array<Record<string, unknown>> }> }).messages[0].content;
		expect(content).toContainEqual({
			document: expect.objectContaining({ format: "pdf", source: { bytes: PDF } }),
		});
	});

	it("OpenRouter sends a file part with the free file-parser engine", async () => {
		const { body } = await wire((fetch) =>
			streamCompletions(
				model("openai-completions", "openrouter", "anthropic/claude-sonnet-4.5", {
					baseUrl: "https://openrouter.ai/api/v1",
				}),
				context(),
				{ apiKey: "k", fetch },
			),
		);
		const sent = body as { messages: Array<{ content: Array<Record<string, unknown>> }>; plugins?: unknown[] };
		expect(sent.messages[0].content).toContainEqual({
			type: "file",
			file: { filename: "spec.pdf", file_data: `data:application/pdf;base64,${PDF}` },
		});
		expect(sent.plugins).toContainEqual({ id: "file-parser", pdf: { engine: "cloudflare-ai" } });
	});
});

describe("document input without support", () => {
	it("refuses a pending document on a text-only model before any request", async () => {
		let sent = false;
		const run = () =>
			streamCompletions(model("openai-completions", "groq", "text-only", { input: ["text"] }), context(), {
				apiKey: "k",
				fetch: async () => {
					sent = true;
					throw new Error("captured");
				},
			}).result();
		await expect(Promise.resolve().then(run)).rejects.toThrow(/does not accept documents/);
		expect(sent).toBe(false);
	});

	it("replaces a document in older history with a note", async () => {
		const history = normalizeContext({
			messages: [
				...context().messages,
				{
					role: "assistant",
					content: [{ type: "text", text: "ok" }],
					api: "openai-completions",
					provider: "groq",
					model: "text-only",
					usage: {
						input: 0,
						output: 0,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "stop",
					timestamp: 1,
				},
				{ role: "user", content: "next", timestamp: 2 },
			],
		});
		const { body } = await wire((fetch) =>
			streamCompletions(model("openai-completions", "groq", "text-only", { input: ["text"] }), history, {
				apiKey: "k",
				fetch,
			}),
		);
		const text = JSON.stringify((body as { messages: unknown[] }).messages);
		expect(text).toContain("document omitted");
		expect(text).not.toContain(PDF);
	});
});
