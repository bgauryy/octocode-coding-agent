/**
 * The context decisions' fixtures (`crates/octocode-core-ai/fixtures/plans/context/`): one line per case of
 * `compaction-plan-cases.ts` with the facts this side extracts and the plan the decision returns. The Rust test reads
 * the same lines and requires the identical plan; this test requires that the extracted facts are the fixture's input
 * and that the registered planner (the Rust addon) returns the fixture's plan. The plans of the first generation are
 * the TypeScript decisions the Rust ones replaced.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getModelPlanner, type ModelPlanKind } from "@octocodeai/octocode-ai";
import { describe, expect, it } from "vitest";
import { cutFacts } from "../src/core/compaction/cut-point.ts";
import {
	compactionCutCases,
	compactionPacingCases,
	compactionTriggerCases,
	contextRoomCases,
	pacingTriggerFacts,
} from "./compaction-plan-cases.ts";

const DIR = fileURLToPath(new URL("../../../crates/octocode-core-ai/fixtures/plans/context/", import.meta.url));

interface Line {
	case: string;
	input: unknown;
	plan: unknown;
}

const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const readLines = (kind: string): Line[] =>
	readFileSync(`${DIR}${kind}.ndjson`, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as Line);

const KINDS: Record<string, () => { name: string; facts: unknown }[]> = {
	"context-room": () => contextRoomCases(),
	"compaction-trigger": () => [
		...compactionTriggerCases(),
		...compactionPacingCases().map((c) => ({ name: c.name, facts: pacingTriggerFacts(c) })),
	],
	"compaction-cut": () =>
		compactionCutCases().map((c) => ({
			name: c.name,
			facts: cutFacts(c.entries, c.start, c.end, c.keep, c.recentTokens),
		})),
};

describe.each(Object.entries(KINDS))("%s fixtures", (kind, makeCases) => {
	it("extracts the fixture's facts for every case", () => {
		const cases = makeCases();
		const lines = readLines(kind);
		expect(lines.map((line) => line.case)).toEqual(cases.map((c) => c.name));
		for (const [index, line] of lines.entries()) expect(line.input, line.case).toEqual(json(cases[index]?.facts));
	});

	it("gets the fixture's plan from the registered planner for every case", () => {
		const planner = getModelPlanner();
		expect(planner, "build the addon (yarn build:rust)").toBeDefined();
		const differ = readLines(kind).filter(
			(line) => JSON.stringify(planner!.plan(kind as ModelPlanKind, line.input as never)) !== JSON.stringify(line.plan),
		);
		expect(differ.map((line) => line.case)).toEqual([]);
	});
});
