import { describe, expect, it } from "vitest";
import { assertToolRequestContext } from "../src/utils/tool-support.ts";
import type { Model, TranscriptContext } from "../src/types.ts";

const model = (tools?: boolean): Pick<Model<"openai-completions">, "id" | "provider" | "tools"> => ({
	id: "tiny",
	provider: "ollama",
	...(tools === undefined ? {} : { tools }),
});

const withTools: TranscriptContext = {
	messages: [
		{
			role: "system",
			content: "You are an agent.",
			toolsAdded: [{ name: "read", description: "Read a file", parameters: { type: "object", properties: {} } }],
			timestamp: 0,
		},
		{ role: "user", content: "hi", timestamp: 0 },
	],
} as never;
const withoutTools: TranscriptContext = { messages: [{ role: "user", content: "hi", timestamp: 0 }] } as never;

describe("assertToolRequestContext", () => {
	it("refuses a request that declares tools to a model flagged tools: false, naming the fix", () => {
		expect(() => assertToolRequestContext(model(false), withTools.messages)).toThrow(
			/ollama\/tiny.*does not support tools.*"tools": false/s,
		);
	});

	it("lets a tool-less request through to a model flagged tools: false", () => {
		expect(() => assertToolRequestContext(model(false), withoutTools.messages)).not.toThrow();
	});

	it("does not refuse models that support tools or leave the flag unset", () => {
		expect(() => assertToolRequestContext(model(true), withTools.messages)).not.toThrow();
		expect(() => assertToolRequestContext(model(), withTools.messages)).not.toThrow();
	});
});
