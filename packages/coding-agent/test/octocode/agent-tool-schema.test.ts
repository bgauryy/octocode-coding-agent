import type { TSchema } from "typebox";
import { Check } from "typebox/value";
import { writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { anthropicToolSchema } from "../../../ai/src/api/ai-sdk/anthropic-map.ts";
import { capturePayload as bedrockPayload } from "../../../ai/test/bedrock-convert-fixture.ts";
import { googleToolWire as googleTools } from "../../../ai/test/google-fetch-fixture.ts";
import { getCompat } from "../../../ai/src/api/openai-completions/compat.ts";
import { convertTools as completionTools } from "../../../ai/src/api/openai-completions/tools.ts";
import { convertResponsesTools } from "../../../ai/src/api/openai-responses-shared/tools.ts";
import { validateToolArguments } from "../../../ai/src/utils/validation.ts";
import { ENV_AGENT_DIR } from "../../src/config.ts";
import octocode from "../../src/octocode/index.ts";
import { fakeHost } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

afterEach(() => vi.unstubAllEnvs());

/** A main session with one fake ACP adapter on PATH and external agents on, so every tool registers. */
async function session() {
	const bin = tmp();
	writeFileSync(join(bin, "codex-acp"), "#!/bin/sh\n", { mode: 0o755 });
	vi.stubEnv("PATH", `${bin}${delimiter}${process.env.PATH ?? ""}`);
	const home = tmp();
	vi.stubEnv("OCTOCODE_HOME", home);
	vi.stubEnv(ENV_AGENT_DIR, home);
	writeFileSync(join(home, "settings.json"), JSON.stringify({ externalAgents: true }));
	const fake = fakeHost();
	await octocode(fake.api);
	return fake.tools;
}

const FAMILY = ["agent", "coordinate", "sendMessage"];
const declared = (tool: { parameters: unknown }) => Object.keys((tool.parameters as { properties: object }).properties);
const size = (tool: { parameters: unknown; description: string }) =>
	JSON.stringify(tool.parameters).length + tool.description.length;

const compat = getCompat({
	api: "openai-completions",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 8192,
	id: "test",
	name: "Test",
});

describe("the agent tools' schemas", () => {
	it("declares each tool as one strict object, `reason` first and required, with no union", async () => {
		const tools = await session();
		for (const name of FAMILY) {
			const schema = tools.get(name)!.parameters as {
				required: string[];
				properties: object;
				additionalProperties?: boolean;
			};
			expect(Object.keys(schema.properties)[0]).toBe("reason");
			expect(schema.required).toContain("reason");
			expect(JSON.stringify(schema)).not.toMatch(/anyOf|oneOf|allOf/u);
		}
	});

	it("declares the common fields and names the rest in the description, still accepted", async () => {
		const tools = await session();
		const agent = tools.get("agent")!;
		const rareValues: Record<string, unknown> = { skills: ["x"], servers: ["x"], after: ["x"], hooks: "off" };
		for (const [rare, value] of Object.entries(rareValues)) {
			expect(declared(agent)).not.toContain(rare);
			expect(agent.description).toContain(rare);
			expect(() =>
				validateToolArguments(agent, {
					type: "toolCall",
					id: "c",
					name: "agent",
					arguments: { goal: "g", task: "t", reason: "r", [rare]: value } as never,
				}),
			).not.toThrow();
		}
		expect(() =>
			validateToolArguments(agent, {
				type: "toolCall",
				id: "c",
				name: "agent",
				arguments: { goal: "g", task: "t", reason: "r", bogus: 1 },
			}),
		).toThrow();
	});

	it("enforces positive request caps in validation without unsupported provider keywords", async () => {
		const agent = (await session()).get("agent")!;
		const cap = agent.parameters.properties.maxRequests;
		expect(cap.description).toMatch(/positive/i);
		expect(cap).not.toHaveProperty("minimum");
		for (const maxRequests of [-1, 0, 1]) {
			const args = { task: "Read", goal: "Review", reason: "review", maxRequests };
			expect(Check(agent.validationParameters, args)).toBe(maxRequests === 1);
		}
	});

	it("answers a rejected hidden field with its schema (single and tasks batch)", async () => {
		const tools = await session();
		const agent = tools.get("agent")!;
		try {
			validateToolArguments(agent, {
				type: "toolCall",
				id: "c",
				name: "agent",
				arguments: { goal: "g", task: "t", reason: "r", servers: { a: 1 } },
			});
			throw new Error("accepted");
		} catch (error) {
			expect(String(error)).toContain("servers");
			expect(String(error)).toContain("Field schema (JSON Schema):");
		}
		await expect(
			agent.execute(
				"b1",
				{ reason: "r", tasks: [{ goal: "g", task: "t", servers: { a: 1 } }] },
				undefined,
				undefined,
				{},
			),
		).rejects.toThrow(/Field schema \(JSON Schema\):.*"servers"/s);
	});

	it("keeps the main declaration of the family within its measured size (4_467 chars)", async () => {
		const tools = await session();
		const total = FAMILY.reduce((sum, name) => sum + size(tools.get(name)! as never), 0);
		expect(total).toBeLessThanOrEqual(4_500);
	});

	it("keeps the same objects in every provider projection", async () => {
		const tools = await session();
		const tool = tools.get("agent")!;
		const responses = convertResponsesTools([tool])[0];
		const completions = completionTools([tool], compat)[0];
		const bedrock = (await bedrockPayload({
			messages: [{ role: "user", content: "go", timestamp: 0 }],
			tools: [tool],
		})) as { toolConfig: { tools: { toolSpec: { inputSchema: { json: unknown } } }[] } };
		if (responses.type !== "function" || completions.type !== "function") throw new Error("not a function tool");
		const schemas = [
			responses.parameters,
			completions.function.parameters,
			(await googleTools([tool]))![0].functionDeclarations[0].parametersJsonSchema,
			anthropicToolSchema(tool, false).schema,
			bedrock.toolConfig.tools[0].toolSpec.inputSchema.json,
		] as TSchema[];
		for (const schema of schemas) {
			for (const keyword of ["anyOf", "oneOf", "allOf"]) expect(schema).not.toHaveProperty(keyword);
			expect(Check(schema, { goal: "g", task: "t", reason: "r" })).toBe(true);
		}
	});
	it("accepts every field its description lists as also accepted, and still refuses an undeclared one", async () => {
		const tools = await session();
		for (const name of FAMILY) {
			const tool = tools.get(name)! as unknown as {
				description: string;
				validationParameters: { properties: Record<string, unknown>; additionalProperties?: boolean };
			};
			const listed = /Also accepted: ([^;.]+)/.exec(tool.description)?.[1].split(", ") ?? [];
			for (const field of listed)
				expect(tool.validationParameters.properties, `${name}.${field}`).toHaveProperty(field);
			expect(tool.validationParameters.additionalProperties, name).toBe(false);
		}
	});
});
