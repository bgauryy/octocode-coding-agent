import type { Api, Model } from "@octocodeai/octocode-ai";
import { isResponsesApi } from "@octocodeai/octocode-ai/utils/provider-host";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { estimateInstructionPrefixTokens } from "../src/core/cache-warmer/economics.ts";

function modelFor<TApi extends Api>(api: TApi): Model<TApi> {
	return {
		id: "m",
		name: "M",
		provider: "p",
		api,
		baseUrl: "https://example.test/v1",
		reasoning: false,
		input: ["text"],
		contextWindow: 100000,
		maxTokens: 1000,
		cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25 },
	};
}

const leading = {
	role: "system" as const,
	content: "b".repeat(2_500),
	sections: { work: "s".repeat(2_500), project_context: "p".repeat(50_000), cwd: "/tmp/work" },
	toolsAdded: ["read", "agent"].map((name) => ({ name, description: name, parameters: Type.Object({}) })),
	timestamp: 0,
};
const task = { role: "user" as const, content: "task", timestamp: 1 };
const options = {
	cacheRetention: "short",
	instructionCacheRetention: "long",
	roleVariantTools: new Set(["agent"]),
} as const;

describe("Responses API family", () => {
	it("names every Responses id and nothing else", () => {
		for (const api of ["openai-responses", "openresponses", "azure-openai-responses"])
			expect(isResponsesApi(api)).toBe(true);
		for (const api of ["openai-completions", "anthropic-messages", "bedrock-converse-stream", undefined])
			expect(isResponsesApi(api)).toBe(false);
	});

	it("estimates the instruction prefix the same for openresponses as for openai-responses", () => {
		const estimate = (api: Api) =>
			estimateInstructionPrefixTokens(
				{ messages: [leading, task, { ...task, content: "new evidence", timestamp: 3 }] },
				modelFor(api),
				options,
			);
		// The workspace block (project instructions) carries no explicit breakpoint: it is not part of the cached prefix.
		const unsplit = estimateInstructionPrefixTokens({ messages: [leading, task] }, modelFor("openai-responses"), {
			...options,
			env: { OCTOCODE_INSTRUCTION_CACHE_SPLIT: "off" },
		});
		expect(estimate("openai-responses")).toBeLessThan(unsplit - 10_000);
		expect(estimate("openresponses")).toBe(estimate("openai-responses"));
		expect(estimate("azure-openai-responses")).toBe(estimate("openai-responses"));
	});
});
