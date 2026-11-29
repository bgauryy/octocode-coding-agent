import type { Api, Model } from "@octocodeai/octocode-ai";
import { describe, expect, it } from "vitest";
import type { ModelsJsonModel } from "../src/core/model-config.ts";
import { applyModelsJson } from "../src/core/provider-composer/models.ts";

function define(extra: Partial<ModelsJsonModel>): Model<Api> | undefined {
	const models = applyModelsJson("local", [], {
		api: "openai-completions",
		baseUrl: "http://localhost:11434/v1",
		models: [{ id: "tiny", ...extra }],
	});
	return models[0] as Model<Api> | undefined;
}

describe("models.json tools flag", () => {
	it("carries tools: false onto the model", () => {
		expect(define({ tools: false })?.tools).toBe(false);
	});

	it("leaves the flag unset by default", () => {
		expect(define({})?.tools).toBeUndefined();
	});
});
