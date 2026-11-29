import { describe, expect, it } from "vitest";
import { ollamaToolSupport, withToolSupport } from "../src/core/provider-templates/tool-support.ts";

const show = (capabilities: unknown, status = 200) =>
	(async () => new Response(JSON.stringify({ capabilities }), { status })) as typeof fetch;

describe("Ollama tool support probe", () => {
	it("reads the capabilities /api/show reports", async () => {
		expect(await ollamaToolSupport("http://localhost:11434/v1", "llama3.2", show(["completion", "tools"]))).toBe(true);
		expect(await ollamaToolSupport("http://localhost:11434/v1", "gemma", show(["completion"]))).toBe(false);
	});

	it("asks the server root, with the model name", async () => {
		const calls: { url: string; body: unknown }[] = [];
		const fetchFn = (async (url: string, init: RequestInit) => {
			calls.push({ url, body: JSON.parse(init.body as string) });
			return new Response(JSON.stringify({ capabilities: ["tools"] }));
		}) as unknown as typeof fetch;
		await ollamaToolSupport("http://localhost:11434/v1", "llama3.2", fetchFn);
		expect(calls).toEqual([{ url: "http://localhost:11434/api/show", body: { model: "llama3.2" } }]);
	});

	it("says nothing when the server does not answer or reports no capabilities", async () => {
		expect(await ollamaToolSupport("http://localhost:11434/v1", "x", show(undefined))).toBeUndefined();
		expect(await ollamaToolSupport("http://localhost:11434/v1", "x", show([], 404))).toBeUndefined();
		const down = (async () => {
			throw new TypeError("fetch failed");
		}) as typeof fetch;
		expect(await ollamaToolSupport("http://localhost:11434/v1", "x", down)).toBeUndefined();
	});
});

describe("withToolSupport", () => {
	it("flags only the models the probe says have no tools", () => {
		const probed = new Map<string, boolean | undefined>([
			["a", false],
			["b", true],
			["c", undefined],
		]);
		expect(withToolSupport([{ id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }], probed)).toEqual([
			{ id: "a", tools: false },
			{ id: "b" },
			{ id: "c" },
			{ id: "d" },
		]);
	});
});
