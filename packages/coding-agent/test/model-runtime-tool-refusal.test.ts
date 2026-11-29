import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryCredentialStore } from "@octocodeai/octocode-ai";
import { afterEach, describe, expect, it } from "vitest";
import { ModelRuntime } from "../src/core/model-runtime.ts";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function runtimeWith(tools: boolean | undefined) {
	const dir = mkdtempSync(join(tmpdir(), "tools-flag-"));
	dirs.push(dir);
	const modelsPath = join(dir, "models.json");
	writeFileSync(
		modelsPath,
		JSON.stringify({
			providers: {
				local: {
					baseUrl: "http://127.0.0.1:9/v1",
					api: "openai-completions",
					apiKey: "none",
					models: [{ id: "tiny", ...(tools === undefined ? {} : { tools }) }],
				},
			},
		}),
	);
	return ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath });
}

const agentTurn = {
	messages: [
		{
			role: "system",
			content: "agent",
			toolsAdded: [{ name: "read", description: "Read", parameters: { type: "object", properties: {} } }],
			timestamp: 0,
		},
		{ role: "user", content: "hi", timestamp: 0 },
	],
} as never;

describe("tool turns on a model flagged tools: false", () => {
	it("are refused with an explanation before any request", async () => {
		const runtime = await runtimeWith(false);
		const model = runtime.getModel("local", "tiny");
		expect(model?.tools).toBe(false);
		const result = await runtime.streamSimple(model!, agentTurn).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toMatch(/local\/tiny does not support tools.*"tools": false/s);
	});

	it("go out for a model without the flag", async () => {
		const runtime = await runtimeWith(undefined);
		const result = await runtime.streamSimple(runtime.getModel("local", "tiny")!, agentTurn).result();
		expect(result.errorMessage ?? "").not.toMatch(/does not support tools/);
	});
});
