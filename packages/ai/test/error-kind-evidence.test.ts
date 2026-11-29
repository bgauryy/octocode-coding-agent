import { describe, expect, it } from "vitest";
import type { AssistantMessage } from "../src/types.ts";
import { providerErrorEvidence } from "../src/utils/error-evidence.ts";
import { classifyErrorKind } from "../src/utils/error-kind.ts";
import { isRetryableAssistantError } from "../src/utils/retry-classes.ts";

const failed = (errorMessage: string, extra: Partial<AssistantMessage> = {}) =>
	({ role: "assistant", stopReason: "error", errorMessage, content: [], ...extra }) as unknown as AssistantMessage;

describe("classifyErrorKind from status and provider code, text last", () => {
	it.each([
		["a 429 whose text names nothing", "Slow down please", { status: 429 }, "rate_limit"],
		["a 429 coded insufficient_quota", "Nope", { status: 429, codes: ["insufficient_quota"] }, "quota"],
		["a 401", "Nope", { status: 401 }, "auth"],
		["a 403 with a plain refusal", "Nope", { status: 403 }, "auth"],
		["a 413", "Nope", { status: 413 }, "context_overflow"],
		["code context_length_exceeded", "Nope", { status: 400, codes: ["context_length_exceeded"] }, "context_overflow"],
		["a 529", "Nope", { status: 529 }, "overloaded"],
		["a 503", "Nope", { status: 503 }, "overloaded"],
		["a 400", "Nope", { status: 400 }, "invalid_request"],
		["RESOURCE_EXHAUSTED", "Nope", { codes: ["resource_exhausted"] }, "rate_limit"],
		["a 400 whose text refuses the key", "API key not valid. Please pass a valid API key.", { status: 400 }, "auth"],
		["a 429 with a usage-limit text", "You have hit your ChatGPT usage limit", { status: 429 }, "quota"],
	] as const)("%s", (_name, text, evidence, kind) => {
		expect(classifyErrorKind(failed(text), evidence)).toBe(kind);
	});

	it("still reads the text when no status or code came with the failure", () => {
		expect(classifyErrorKind(failed("503 Service Unavailable"))).toBe("overloaded");
	});
});

describe("providerErrorEvidence", () => {
	it("reads the HTTP status and the codes of the vendors' error bodies", () => {
		const openai = Object.assign(new Error("x"), {
			status: 429,
			error: { code: "insufficient_quota", type: "insufficient_quota" },
		});
		expect(providerErrorEvidence(openai)).toEqual({ status: 429, codes: ["insufficient_quota"] });
		const google = Object.assign(new Error("x"), {
			statusCode: 429,
			responseBody: JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED" } }),
		});
		expect(providerErrorEvidence(google)).toEqual({ status: 429, codes: ["resource_exhausted"] });
		const anthropic = Object.assign(new Error("x"), {
			status: 529,
			error: { type: "error", error: { type: "overloaded_error" } },
		});
		expect(providerErrorEvidence(anthropic)).toEqual({ status: 529, codes: ["overloaded_error"] });
	});
});

describe("retry reads the kind before the text", () => {
	it("retries a rate limit or overload whatever its wording", () => {
		expect(isRetryableAssistantError(failed("Slow down please", { errorKind: "rate_limit" }))).toBe(true);
		expect(isRetryableAssistantError(failed("Nope", { errorKind: "overloaded" }))).toBe(true);
	});

	it("does not retry a final kind, even when its text reads like a transient one", () => {
		for (const errorKind of ["auth", "quota", "invalid_request", "context_overflow"] as const)
			expect(isRetryableAssistantError(failed("503 overloaded, try again", { errorKind }))).toBe(false);
	});

	it("falls back to the text without a kind", () => {
		expect(isRetryableAssistantError(failed("503 overloaded"))).toBe(true);
	});
});
