import { describe, expect, it } from "vitest";
import { stream as streamAnthropic } from "../src/api/anthropic-messages.ts";
import { stream as streamBedrock } from "../src/api/bedrock-converse-stream.ts";
import { stream as streamGoogle } from "../src/api/google-generative-ai.ts";
import { stream as streamVertex } from "../src/api/google-vertex.ts";
import { stream as streamCompletions } from "../src/api/openai-completions.ts";
import { stream as streamResponses } from "../src/api/openai-responses.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import type { AssistantMessage, ErrorKind } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { classifyErrorKind } from "../src/utils/error-kind.ts";

const context = normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 0 }] });

type Vendor = "anthropic" | "openai" | "gemini" | "vertex" | "bedrock" | "completions";

/** One failed request through the real adapter, answered with the vendor's documented error body. */
async function failure(vendor: Vendor, status: number, body: unknown, headers: Record<string, string> = {}) {
	const fetch = async () => Response.json(body, { status, headers });
	const common = { apiKey: "fixture", maxRetries: 0, fetch, env: { GOOGLE_VERTEX_API_KEY: "fixture" } };
	const run = {
		anthropic: () => streamAnthropic(getBuiltinModel("anthropic", "claude-sonnet-4-5"), context, common),
		openai: () => streamResponses(getBuiltinModel("openai", "gpt-5"), context, common),
		gemini: () => streamGoogle(getBuiltinModel("google", "gemini-2.5-flash"), context, common),
		vertex: () => streamVertex(getBuiltinModel("google-vertex", "gemini-3-flash-preview"), context, common),
		bedrock: () =>
			streamBedrock(getBuiltinModel("amazon-bedrock", "us.anthropic.claude-sonnet-4-5-20250929-v1:0"), context, {
				...common,
				cacheRetention: "none",
			}),
		completions: () => streamCompletions(getBuiltinModel("groq", "llama-3.3-70b-versatile"), context, common),
	}[vendor];
	return run().result();
}

const cases: Array<[string, Vendor, number, unknown, ErrorKind, Record<string, string>?]> = [
	[
		"Anthropic overloaded_error",
		"anthropic",
		529,
		{ type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
		"overloaded",
	],
	[
		"Anthropic rate_limit_error",
		"anthropic",
		429,
		{
			type: "error",
			error: { type: "rate_limit_error", message: "Number of request tokens has exceeded your per-minute rate limit" },
		},
		"rate_limit",
		{ "retry-after": "3" },
	],
	[
		"Anthropic prompt too long",
		"anthropic",
		400,
		{
			type: "error",
			error: { type: "invalid_request_error", message: "prompt is too long: 250000 tokens > 200000 maximum" },
		},
		"context_overflow",
	],
	[
		"Anthropic bad key",
		"anthropic",
		401,
		{ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } },
		"auth",
	],
	[
		"Anthropic bad request",
		"anthropic",
		400,
		{
			type: "error",
			error: { type: "invalid_request_error", message: "messages.0.content: Input should be a valid list" },
		},
		"invalid_request",
	],
	[
		"OpenAI insufficient_quota",
		"openai",
		429,
		{ error: { message: "You exceeded your current quota", type: "insufficient_quota", code: "insufficient_quota" } },
		"quota",
	],
	[
		"OpenAI rate limit",
		"openai",
		429,
		{
			error: {
				message: "Rate limit reached for gpt-5 in organization org-1",
				type: "requests",
				code: "rate_limit_exceeded",
			},
		},
		"rate_limit",
	],
	[
		"OpenAI context length",
		"openai",
		400,
		{
			error: {
				message: "Your input exceeds the context window of this model.",
				type: "invalid_request_error",
				code: "context_length_exceeded",
			},
		},
		"context_overflow",
	],
	[
		"OpenAI bad key",
		"openai",
		401,
		{
			error: {
				message: "Incorrect API key provided: sk-fixture",
				type: "invalid_request_error",
				code: "invalid_api_key",
			},
		},
		"auth",
	],
	[
		"Gemini RESOURCE_EXHAUSTED",
		"gemini",
		429,
		{
			error: {
				code: 429,
				message: "Resource has been exhausted (e.g. check quota).",
				status: "RESOURCE_EXHAUSTED",
				details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "34s" }],
			},
		},
		"rate_limit",
	],
	[
		"Gemini token limit",
		"gemini",
		400,
		{
			error: {
				code: 400,
				message: "The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).",
				status: "INVALID_ARGUMENT",
			},
		},
		"context_overflow",
	],
	[
		"Gemini bad key",
		"gemini",
		400,
		{ error: { code: 400, message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT" } },
		"auth",
	],
	[
		"Gemini invalid argument",
		"gemini",
		400,
		{ error: { code: 400, message: 'Invalid JSON payload received. Unknown name "foo"', status: "INVALID_ARGUMENT" } },
		"invalid_request",
	],
	[
		"Gemini overloaded",
		"gemini",
		503,
		{ error: { code: 503, message: "The model is overloaded. Please try again later.", status: "UNAVAILABLE" } },
		"overloaded",
	],
	[
		"Vertex RESOURCE_EXHAUSTED",
		"vertex",
		429,
		{
			error: {
				code: 429,
				message: "Quota exceeded for aiplatform.googleapis.com/generate_content_requests_per_minute.",
				status: "RESOURCE_EXHAUSTED",
				details: [{ "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "12s" }],
			},
		},
		"rate_limit",
	],
	[
		"Bedrock throttling",
		"bedrock",
		429,
		{ message: "Too many requests, please wait before trying again." },
		"rate_limit",
		{ "x-amzn-errortype": "ThrottlingException:http://internal.amazon.com/coral/com.amazon.bedrock/" },
	],
	[
		"Bedrock validation",
		"bedrock",
		400,
		{ message: "The provided model identifier is invalid." },
		"invalid_request",
		{ "x-amzn-errortype": "ValidationException:http://internal.amazon.com/coral/com.amazon.bedrock/" },
	],
	[
		"Bedrock expired token",
		"bedrock",
		403,
		{ message: "The security token included in the request is expired" },
		"auth",
		{ "x-amzn-errortype": "ExpiredTokenException:http://internal.amazon.com/coral/com.amazon.bedrock/" },
	],
	[
		"Chat completions overloaded",
		"completions",
		503,
		{ error: { message: "The server is overloaded or not ready yet.", type: "server_error" } },
		"overloaded",
	],
];

describe("errorKind from real adapter failures", () => {
	it.each(cases)("%s", async (_name, vendor, status, body, kind, headers) => {
		const result = await failure(vendor, status, body, headers);
		expect(result.stopReason).toBe("error");
		expect(result.errorKind).toBe(kind);
	});

	it("still reports RetryInfo for the Gemini and Vertex 429 bodies", async () => {
		expect((await failure("gemini", 429, cases[9][3])).retryAfterMs).toBe(34000);
		expect((await failure("vertex", 429, cases[14][3])).retryAfterMs).toBe(12000);
	});
});

describe("classifyErrorKind", () => {
	const message = (errorMessage: string): AssistantMessage =>
		({
			role: "assistant",
			stopReason: "error",
			errorMessage,
			provider: "x",
			content: [],
		}) as unknown as AssistantMessage;

	it("leaves a successful or unexplained message unclassified", () => {
		expect(classifyErrorKind({ ...message("429"), stopReason: "stop" })).toBeUndefined();
		expect(classifyErrorKind(message("Provider finish reason: error"))).toBeUndefined();
	});

	it("prefers quota over rate limit for a billing 429", () => {
		expect(classifyErrorKind(message("429 rate_limit_error enforced_spend_limit_reached"))).toBe("quota");
	});
});
