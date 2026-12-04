/**
 * The OpenAI model-policy fixtures: for each decision (Responses request and limits, Chat Completions marks,
 * reasoning and request) one line per case with the facts the decision reads and the plan it must return, under
 * `crates/octocode-core-ai/fixtures/plans/openai/`. The Rust test reads the same lines and requires the identical
 * plan; this test requires that
 *   - the facts TypeScript extracts from the case matrix (`openai-plan-cases.ts`, `completions-plan-cases.ts`) are the
 *     fixture's input, line for line, and
 *   - the registered planner (the Rust addon) returns the fixture's plan for every input.
 *
 * `OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1` rewrites the files: the input is always the extraction's; the plan is kept
 * from the existing line when its input did not change, and a new or changed input takes the registered planner's plan
 * (read that diff: it is a decision nobody has checked yet). The decisions were TypeScript functions that the Rust ones
 * replaced, so the plans of the first generation are the TypeScript decisions.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import { getModelPlanner, type ModelPlanKind } from "../../src/model-planner.ts";
import { completionsMarksCases, completionsReasoningCases, completionsRequestCases } from "./completions-plan-cases.ts";
import { responsesLimitsCases, responsesRequestCases } from "./openai-plan-cases.ts";

const DIR = fileURLToPath(new URL("../../../../crates/octocode-core-ai/fixtures/plans/openai/", import.meta.url));
const UPDATE = process.env.OCTOCODE_TEST_UPDATE_WIRE_FIXTURES === "1";

const KINDS: Record<string, () => { name: string; facts: unknown }[]> = {
	"responses-request": responsesRequestCases,
	"responses-limits": responsesLimitsCases,
	"completions-marks": completionsMarksCases,
	"completions-reasoning": completionsReasoningCases,
	"completions-request": completionsRequestCases,
};

interface Line {
	case: string;
	input: unknown;
	plan: unknown;
}

const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const readLines = (file: string): Line[] =>
	existsSync(file)
		? readFileSync(file, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as Line)
		: [];

describe.each(Object.entries(KINDS) as [ModelPlanKind, () => { name: string; facts: unknown }[]][])(
	"openai plan fixtures: %s",
	(kind, makeCases) => {
		const file = `${DIR}${kind}.ndjson`;
		const cases = makeCases();

		if (UPDATE)
			it("writes the fixture file", () => {
				const planner = getModelPlanner();
				expect(planner, "build the addon (yarn build:rust) to write fixtures").toBeDefined();
				const known = new Map(readLines(file).map((line) => [line.case, line]));
				const lines = cases.map(({ name, facts }) => {
					const input = json(facts);
					const old = known.get(name);
					const plan =
						old && JSON.stringify(old.input) === JSON.stringify(input)
							? old.plan
							: json(planner!.plan(kind, facts as never));
					return JSON.stringify({ case: name, input, plan });
				});
				mkdirSync(dirname(file), { recursive: true });
				writeFileSync(file, `${lines.join("\n")}\n`);
			});

		it("has one fixture line per case, with the facts TypeScript extracts", () => {
			const lines = readLines(file);
			expect(
				lines.map((line) => line.case),
				`${kind}.ndjson is stale: run OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1 on this test`,
			).toEqual(cases.map((c) => c.name));
			for (const [index, line] of lines.entries()) expect(line.input, line.case).toEqual(json(cases[index].facts));
		});

		it("the registered planner returns the fixture's plan for every input", () => {
			const planner = getModelPlanner();
			expect(planner, "no model planner is registered: build the addon with `yarn build:rust`").toBeDefined();
			const wrong = readLines(file).filter(
				(line) => !isDeepStrictEqual(json(planner!.plan(kind, line.input as never)), line.plan),
			);
			expect(wrong.map((line) => line.case)).toEqual([]);
		});
	},
);
