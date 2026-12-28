import { expect, it } from "vitest";
import { script } from "../src/gateway.ts";
import { chat, gateway } from "./helpers.ts";
const base = { model: "fixture", messages: [{ role: "user", content: "stable body" }] };
it("never counts a failed request, a disconnect or a different cache key as warm", async () => {
	const g = await gateway({
		responder: script([
			{ error: { status: 429, message: "wait" } },
			{ disconnect: "before-reply" },
			{ text: "cold" },
			{ text: "hit" },
			{ text: "key" },
		]),
	});
	expect((await chat(g.url, base)).status).toBe(429);
	await expect(chat(g.url, base)).rejects.toThrow();
	for (const payload of [base, base, { ...base, prompt_cache_key: "new" }]) await (await chat(g.url, payload)).text();
	const rows = g.trace.requests;
	expect(rows[2].usage?.cachedTokens).toBe(0);
	expect(rows[3].usage?.cachedTokens).toBeGreaterThan(0);
	expect(rows[4].usage?.cachedTokens).toBe(0);
});
it("samples at arrival and commits a prefix only when the reply finishes", async () => {
	const hold = Promise.withResolvers<void>();
	const seen = Promise.withResolvers<void>();
	const g = await gateway({
		responder: async ({ turn }) => {
			if (turn === 0) {
				seen.resolve();
				await hold.promise;
			}
			return { text: "ok" };
		},
	});
	const first = chat(g.url, base);
	await seen.promise;
	try {
		await (await chat(g.url, base)).text();
	} finally {
		hold.resolve();
		await (await first).text();
	}
	expect(g.trace.requests.map((x) => x.usage?.cachedTokens)).toEqual([0, 0]);
});
it("expires a mock cache entry at the configured boundary and isolates tools and models", async () => {
	let now = 0;
	const g = await gateway({ cacheTtlMs: 5000, cacheClock: () => now });
	async function read(extra: object = {}) {
		await (await chat(g.url, { ...base, ...extra })).text();
		return g.trace.requests.at(-1)?.usage?.cachedTokens;
	}
	expect(await read()).toBe(0);
	now = 4999;
	expect(await read()).toBeGreaterThan(0);
	expect(await read({ model: "changed" })).toBe(0);
	expect(await read({ tools: [{ type: "function", function: { name: "file" } }] })).toBe(0);
	now += 5000;
	expect(await read()).toBe(0);
});
it("keeps sibling spans cold and reuses only the shared prefix after branching", async () => {
	const g = await gateway();
	async function branch(span: string, suffix: string) {
		await (
			await chat(
				g.url,
				{ ...base, messages: [...base.messages, { role: "user", content: suffix }] },
				{ "x-testkit-agent": "worker", "x-testkit-span": span },
			)
		).text();
		return g.trace.requests.at(-1)?.usage;
	}
	expect((await branch("a", "left"))?.cachedTokens).toBe(0);
	expect((await branch("b", "left"))?.cachedTokens).toBe(0);
	const partial = await branch("a", "right".repeat(20));
	expect(partial?.cachedTokens).toBeGreaterThan(0);
	expect(partial?.cachedTokens).toBeLessThan(partial!.promptTokens);
	const hit = await branch("a", "left");
	expect(hit?.cachedTokens).toBe(hit?.promptTokens);
});
