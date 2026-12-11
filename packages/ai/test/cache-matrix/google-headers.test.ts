import { describe, expect, it } from "vitest";
import { normalizeContext } from "../../src/compat.ts";
import { WIRE_CASES, wireRequest } from "./wire.ts";

const context = normalizeContext({
	systemPrompt: "System.",
	messages: [{ role: "user", content: "Hello", timestamp: 1 }],
});

describe("Google and Vertex outgoing headers", () => {
	for (const id of ["google", "vertex"]) {
		it(`${id}: the request reaches the custom fetch with its headers`, async () => {
			const entry = WIRE_CASES.find((candidate) => candidate.id === id)!;
			const wire = await wireRequest(entry, context);
			expect([...wire.headers.keys()].length).toBeGreaterThan(0);
			expect(wire.headers.get("content-type")).toMatch(/json/);
			expect(JSON.stringify([...wire.headers.entries()])).not.toMatch(/cache/i);
		});
	}
});
