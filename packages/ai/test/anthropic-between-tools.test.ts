import { describe, expect, it } from "vitest";
import { streamSimple } from "../src/compat.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import type { Model, SimpleStreamOptions } from "../src/types.ts";

interface Payload {
	thinking?: { type: string };
	output_config?: { effort?: string };
}

async function capture(model: Model<"anthropic-messages">, options?: SimpleStreamOptions): Promise<Payload> {
	let captured: Payload | undefined;
	const stream = streamSimple(
		{ ...model, baseUrl: "http://127.0.0.1:9" },
		{ messages: [{ role: "user", content: "Hello", timestamp: Date.now() }] },
		{
			...options,
			apiKey: "fake-key",
			onPayload: (payload) => {
				captured = payload as Payload;
				throw new Error("payload captured");
			},
		},
	);
	await stream.result();
	if (!captured) throw new Error("no payload");
	return captured;
}

describe("Anthropic between_tools thinking", () => {
	const sonnet = getBuiltinModel("anthropic", "claude-sonnet-5-5");

	it("sends between_tools when thinking is off on a model that refuses disabled", async () => {
		const payload = await capture(sonnet);
		expect(payload.thinking).toEqual({ type: "between_tools" });
		expect(["low", "medium", "high", undefined]).toContain(payload.output_config?.effort);
	});

	it("keeps adaptive thinking with the chosen effort when thinking is on", async () => {
		const payload = await capture(sonnet, { reasoning: "high" });
		expect(payload.thinking?.type).toBe("adaptive");
		expect(payload.output_config?.effort).toBe("high");
	});

	it("leaves models that accept disabled on disabled", async () => {
		const payload = await capture(getBuiltinModel("anthropic", "claude-opus-5"));
		expect(payload.thinking?.type).toBe("disabled");
	});

	it("records each model's default effort", () => {
		expect(sonnet.defaultEffort).toBe("high");
		expect(getBuiltinModel("anthropic", "claude-opus-5-5").defaultEffort).toBe("medium");
		expect(getBuiltinModel("anthropic", "claude-haiku-5-5").defaultEffort).toBe("medium");
	});
});
