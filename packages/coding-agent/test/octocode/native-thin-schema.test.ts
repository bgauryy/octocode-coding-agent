import { afterEach, describe, expect, it, vi } from "vitest";
import { deferredInputSchema } from "../../../mcp/src/deferred-schema.ts";
import { restoredSchemas } from "../../src/octocode/compaction/deferred-schemas.ts";
import { registerAskUser } from "../../src/octocode/native/tools/ask-user/tool.ts";
import { registerBacklogPlanTool } from "../../src/octocode/native/tools/backlog-plan/tool.ts";
import { withNativeDeferral } from "../../src/octocode/permission/native-deferral.ts";
import {
	NATIVE_PINNABLE_TOOLS,
	NATIVE_TOOL_TIERS,
	NATIVE_USAGE_ONLY_TOOLS,
} from "@octocodeai/octocode-contracts/config";
import { fakeHost } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

afterEach(() => vi.unstubAllEnvs());

type Hinted = {
	name: string;
	parameters: { properties: Record<string, any> };
	validationParameters: unknown;
	validationHint: (failure: { envelope: boolean; properties: string[] }) => string;
};

function thin(name: "askUser" | "backlogPlan"): {
	thin: Hinted;
	full: Hinted;
	settings: { settings: { get: () => object } };
} {
	vi.stubEnv("OCTOCODE_CODING_AGENT_DIR", tmp());
	const fake = fakeHost();
	if (name === "askUser") registerAskUser(fake.api);
	else registerBacklogPlanTool(fake.api, { isSubagent: false, env: {}, changed: () => undefined });
	const full = fake.tools.get(name);
	const settings = { settings: { get: () => ({ mcpExposure: "recent", nativeToolExposure: { [name]: "deferred" } }) } };
	const deferred = withNativeDeferral(settings as never, full);
	return { thin: deferred as never, full, settings };
}

describe("thin native declarations keep the item shape", () => {
	it("askUser names a question's fields and an option's fields", () => {
		const { thin: tool } = thin("askUser");
		const item = tool.parameters.properties.questions.items;
		expect(Object.keys(item.properties)).toEqual(expect.arrayContaining(["question", "header", "options", "type"]));
		expect(item.required).toContain("question");
		expect(item.properties.type.enum).toEqual(["text", "choice", "multi"]);
	});

	it("backlogPlan names the fields of an items entry", () => {
		const { thin: tool } = thin("backlogPlan");
		expect(Object.keys(tool.parameters.properties.items.items?.properties ?? {})).toEqual(
			expect.arrayContaining(["title", "goal", "why"]),
		);
	});
});

describe("a deferred native tool remembers the schema it declares", () => {
	it("stores tool.parameters, not the looser validation schema, so a compaction restores the declared item shape", () => {
		const { thin: tool, full } = thin("backlogPlan");
		expect(deferredInputSchema(tool.parameters)).toBe(full.parameters);
		const restored = restoredSchemas([tool], ["backlogPlan"], ["backlogPlan"], 100_000);
		expect(restored?.content).toContain('"title"');
	});
});

describe("a refused call sends the schema once", () => {
	const model = {
		id: "claude-native",
		name: "Claude native",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "http://127.0.0.1:9",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 100000,
		maxTokens: 1000,
		compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true },
	};
	const redeclared = async (refuse: boolean): Promise<string[]> => {
		const { thin: tool, settings } = thin("askUser");
		const registered: string[] = [];
		const api = Object.assign(settings, { tools: { register: (d: { name: string }) => registered.push(d.name) } });
		if (refuse) {
			const hint = tool.validationHint({ envelope: false, properties: ["questions"] });
			expect(hint).toContain("Input schema (JSON Schema)");
		} else {
			await (tool as never as { execute: (...a: unknown[]) => Promise<unknown> })
				.execute("c", {})
				.catch(() => undefined);
		}
		const { redeclareLoadedNatives } = await import("../../src/octocode/permission/native-deferral.ts");
		redeclareLoadedNatives(api, { model });
		return registered;
	};

	it("redeclares a loaded tool in place after a call (control)", async () => {
		expect(await redeclared(false)).toEqual(["askUser"]);
	});

	it("does not redeclare after a refusal, which already printed the schema", async () => {
		expect(await redeclared(true)).toEqual([]);
	});
});

describe("render", () => {
	it("is listed in a tool exposure list, since its tier is common", () => {
		expect(NATIVE_TOOL_TIERS.render).toBe("common");
		const listed = [...NATIVE_PINNABLE_TOOLS, ...NATIVE_USAGE_ONLY_TOOLS] as string[];
		expect(listed).toContain("render");
	});
});

describe("a backlogPlan call the schema refuses", () => {
	it("names the fields of an items entry through its validation hint", () => {
		const { full } = thin("backlogPlan");
		const hint = full.validationHint({ envelope: false, properties: ["items"] });
		expect(hint).toMatch(/title/);
		expect(hint).toMatch(/items takes one entry per item/);
	});
});

it("retains the full timeout warning before a first askUser call and keeps other prose deferred", () => {
	const { thin: tool, full } = thin("askUser");
	const { timeout, questions } = tool.parameters.properties;
	expect(timeout.description).toBe(full.parameters.properties.timeout.description);
	expect(timeout.description).toMatch(/routine/i);
	expect(questions.items.properties.question.description).toBeUndefined();
});
