/**
 * The Bedrock Converse and Gemini model-policy fixtures: for each decision one line per case with the facts the decision
 * reads and the plan it must return (or the message of the error it must fail with), under
 * `crates/octocode-core-ai/fixtures/plans/bedrock/` and `.../google/`. The Rust test reads the same lines and requires
 * the identical plan; this test requires that
 *   - the facts TypeScript extracts from the case matrices (`bedrock-plan-cases.ts`, `google-plan-cases.ts`) are the
 *     fixture's input, line for line, and
 *   - the registered planner (the Rust addon) returns the fixture's plan, or fails with its message, for every input.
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
import { getModelPlanner, type ModelPlanKind, type ModelPlanner } from "../../src/model-planner.ts";
import { BEDROCK_KINDS } from "./bedrock-plan-cases.ts";
import { GOOGLE_KINDS } from "./google-plan-cases.ts";

const ROOT = fileURLToPath(new URL("../../../../crates/octocode-core-ai/fixtures/plans/", import.meta.url));
const UPDATE = process.env.OCTOCODE_TEST_UPDATE_WIRE_FIXTURES === "1";

interface Line {
	case: string;
	input: unknown;
	plan?: unknown;
	error?: string;
}

const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const readLines = (file: string): Line[] =>
	existsSync(file)
		? readFileSync(file, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as Line)
		: [];

/** What the planner answers for `facts`: its plan, or the message it fails with. */
function answer(planner: ModelPlanner, kind: ModelPlanKind, facts: unknown): Pick<Line, "plan" | "error"> {
	try {
		return { plan: json(planner.plan(kind, facts as never)) };
	} catch (error) {
		return { error: (error as Error).message };
	}
}

type Kinds = Record<string, () => { name: string; facts: unknown }[]>;

describe.each([
	["bedrock", BEDROCK_KINDS],
	["google", GOOGLE_KINDS],
] as [string, Kinds][])("%s plan fixtures", (dir, kinds) => {
	describe.each(Object.entries(kinds))("%s", (kind, makeCases) => {
		const file = `${ROOT}${dir}/${kind}.ndjson`;
		const cases = makeCases();

		if (UPDATE)
			it("writes the fixture file", () => {
				const planner = getModelPlanner();
				expect(planner, "build the addon (yarn build:rust) to write fixtures").toBeDefined();
				const known = new Map(readLines(file).map((line) => [line.case, line]));
				const lines = cases.map(({ name, facts }) => {
					const input = json(facts);
					const old = known.get(name);
					const decided =
						old && JSON.stringify(old.input) === JSON.stringify(input)
							? { plan: old.plan, error: old.error }
							: answer(planner!, kind as ModelPlanKind, facts);
					return JSON.stringify({
						case: name,
						input,
						...(decided.error === undefined ? { plan: decided.plan } : { error: decided.error }),
					});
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
			const wrong = readLines(file).filter((line) => {
				const got = answer(planner!, kind as ModelPlanKind, line.input);
				return line.error === undefined
					? got.error !== undefined || !isDeepStrictEqual(got.plan, line.plan)
					: got.error !== line.error;
			});
			expect(wrong.map((line) => line.case)).toEqual([]);
		});
	});
});
