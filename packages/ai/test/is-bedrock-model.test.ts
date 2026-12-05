import { describe, expect, it } from "vitest";
import { isBedrockModel } from "../src/utils/provider-host.ts";

describe("isBedrockModel", () => {
	const mantle = "https://bedrock-mantle.us-east-1.api.aws/v1";
	const runtime = "https://bedrock-runtime.eu-west-1.amazonaws.com";
	it.each([
		[{ api: "bedrock-converse-stream" }, true],
		[{ api: "bedrock-converse-stream", baseUrl: "https://proxy.example/v1" }, true],
		[{ api: "openai-responses", baseUrl: mantle }, true],
		[{ api: "openai-completions", baseUrl: runtime }, true],
		[{ api: "anthropic-messages", baseUrl: mantle }, true],
		[{ baseUrl: mantle }, true],
		[{ api: "openai-responses", baseUrl: "https://api.openai.com/v1" }, false],
		[{ api: "openai-responses", baseUrl: "https://proxy.example/bedrock-runtime.us-east-1.amazonaws.com" }, false],
		[{ api: "openai-responses" }, false],
	])("%j → %s", (model, expected) => {
		expect(isBedrockModel(model)).toBe(expected);
	});
});
