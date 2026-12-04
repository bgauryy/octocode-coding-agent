/**
 * The thinking-level decision's fixtures (`crates/octocode-core-ai/fixtures/plans/thinking-level/`): one line per
 * distinct facts of `thinking-level-cases.ts`. The Rust test requires the identical plan; this test requires that the
 * extracted facts are each fixture's input and that the registered planner returns its plan. The plans of the first
 * generation are the TypeScript rule the Rust one replaced.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { getModelPlanner } from "../src/model-planner.ts";
import { clampThinkingLevel, effortLevel, thinkingLevelFacts } from "../src/models/thinking.ts";
import { LEVELS, thinkingLevelModels } from "./thinking-level-cases.ts";

const FILE = fileURLToPath(
	new URL("../../../crates/octocode-core-ai/fixtures/plans/thinking-level/thinking-level.ndjson", import.meta.url),
);
const lines = readFileSync(FILE, "utf8")
	.split("\n")
	.filter(Boolean)
	.map((line) => JSON.parse(line) as { case: string; input: unknown; plan: unknown });

describe("thinking-level fixtures", () => {
	it("extracts each fixture's facts from its model", () => {
		const inputs = new Set<string>();
		for (const model of thinkingLevelModels())
			for (const level of LEVELS)
				inputs.add(JSON.stringify(JSON.parse(JSON.stringify(thinkingLevelFacts(model, level)))));
		expect([...inputs]).toEqual(lines.map((line) => JSON.stringify(line.input)));
	});

	it("gets each fixture's plan from the registered planner", () => {
		const planner = getModelPlanner();
		expect(planner, "build the addon (yarn build:rust)").toBeDefined();
		const differ = lines.filter(
			(line) => JSON.stringify(planner!.plan("thinking-level", line.input as never)) !== JSON.stringify(line.plan),
		);
		expect(differ.map((line) => line.case)).toEqual([]);
	});

	it("answers the clamp and effort helpers from the plan", () => {
		const model = thinkingLevelModels().find((m) => m.reasoning && m.thinkingLevelMap?.minimal === null)!;
		expect(clampThinkingLevel(model, "minimal")).toBe("low");
		expect(effortLevel(model, "minimal")).toBe("low");
		expect(effortLevel(model, "medium")).toBe("medium");
	});
});
