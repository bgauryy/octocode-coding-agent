import { InMemoryCredentialStore } from "@octocodeai/octocode-ai";
import { describe, expect, it } from "vitest";
import { ModelRuntime } from "../src/core/model-runtime.ts";

describe("ModelRuntime.isModelDeprecated", () => {
	it("reads the status the built-in catalog carries, with no models.dev refresh", async () => {
		const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null });
		expect(runtime.isModelDeprecated({ provider: "anthropic", id: "claude-opus-4-5" })).toBe(true);
		expect(runtime.isModelDeprecated({ provider: "anthropic", id: "not-listed" })).toBe(false);
	});
});
