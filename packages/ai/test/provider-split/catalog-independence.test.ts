import { describe, expect, it, vi } from "vitest";
import type * as AllProviders from "../../src/providers/all.ts";
import type { Api, Model } from "../../src/types.ts";

/** Every provider-split fixture case list, by name, as the cases modules build it. */
async function caseNames(): Promise<Record<string, string[]>> {
	const [anthropic, bedrock, google, responses, completions] = await Promise.all([
		import("./anthropic-plan-cases.ts"),
		import("./bedrock-plan-cases.ts"),
		import("./google-plan-cases.ts"),
		import("./openai-plan-cases.ts"),
		import("./completions-plan-cases.ts"),
	]);
	const names = (cases: { name: string }[]) => cases.map((c) => c.name);
	return {
		anthropicThinking: names(anthropic.thinkingCases()),
		anthropicCache: names(anthropic.cacheCases()),
		bedrockThinking: names(bedrock.thinkingCases()),
		bedrockCache: names(bedrock.cacheCases()),
		googleThinking: names(google.thinkingCases()),
		googleRequest: names(google.requestCases()),
		responsesRequest: names(responses.responsesRequestCases()),
		completionsRequest: names(completions.completionsRequestCases()),
	};
}

describe("provider-split cases do not read the hydrated catalog", () => {
	it("keeps every case list when the catalog gains models", async () => {
		const before = await caseNames();
		vi.resetModules();
		vi.doMock("../../src/providers/all.ts", async (importOriginal) => {
			const actual = await importOriginal<typeof AllProviders>();
			const extra = (provider: string, model: Model<Api>): Model<Api> => ({
				...model,
				provider,
				id: `${model.id}-refresh-addition`,
				thinkingLevelMap: { high: "refreshed" },
				maxTokens: 1,
			});
			return {
				...actual,
				getBuiltinModels: (provider: never) => {
					const models = actual.getBuiltinModels(provider) as Model<Api>[];
					return models.length > 0 ? [extra(provider, models[0]), ...models] : models;
				},
			};
		});
		try {
			const live = await import("../../src/providers/all.ts");
			expect(live.getBuiltinModels("anthropic")[0].id).toMatch(/-refresh-addition$/);
			expect(await caseNames()).toEqual(before);
		} finally {
			vi.doUnmock("../../src/providers/all.ts");
			vi.resetModules();
		}
	});
});
