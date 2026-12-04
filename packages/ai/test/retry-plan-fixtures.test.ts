/**
 * The retry decision's fixture (`crates/octocode-core-ai/fixtures/plans/retry/retry.ndjson`): one line per case of
 * `retry-plan-cases.ts` with the facts `retryFacts` extracts and the plan the decision returns. The Rust test reads the
 * same lines and requires the identical plan; this test requires that the extracted facts are the fixture's input and
 * that the registered planner (the Rust addon) returns the fixture's plan for each. The plans of the first generation
 * are the TypeScript decisions the Rust one replaced.
 *
 * `OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1` rewrites the file: the input is always the extraction's; the plan is kept from
 * the existing line when its input did not change, and a new or changed input takes the planner's plan (read that diff).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { getModelPlanner } from "../src/model-planner.ts";
import { retryFacts } from "../src/utils/retry.ts";
import { retryCases } from "./retry-plan-cases.ts";

const FILE = fileURLToPath(
	new URL("../../../crates/octocode-core-ai/fixtures/plans/retry/retry.ndjson", import.meta.url),
);
const UPDATE = process.env.OCTOCODE_TEST_UPDATE_WIRE_FIXTURES === "1";

interface Line {
	case: string;
	input: unknown;
	plan: unknown;
}

const json = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const readLines = (): Line[] =>
	existsSync(FILE)
		? readFileSync(FILE, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as Line)
		: [];

const cases = retryCases().map((c) => {
	const draws = [...c.random];
	return { name: c.name, facts: json(retryFacts(c.policy, c.failure, c.series, () => draws.shift()!)) };
});

describe("retry plan fixtures", () => {
	if (UPDATE)
		it("writes the fixture file", () => {
			const planner = getModelPlanner();
			expect(planner, "build the addon (yarn build:rust) to write fixtures").toBeDefined();
			const known = new Map(readLines().map((line) => [line.case, line]));
			const lines = cases.map(({ name, facts }) => {
				const old = known.get(name);
				const plan =
					old && JSON.stringify(old.input) === JSON.stringify(facts) ? old.plan : json(planner!.plan("retry", facts));
				return JSON.stringify({ case: name, input: facts, plan });
			});
			mkdirSync(dirname(FILE), { recursive: true });
			writeFileSync(FILE, `${lines.join("\n")}\n`);
		});

	it("extracts the fixture's facts for every case", () => {
		const lines = readLines();
		expect(lines.map((line) => line.case)).toEqual(cases.map((c) => c.name));
		for (const [index, line] of lines.entries()) expect(line.input, line.case).toEqual(cases[index]?.facts);
	});

	it("gets the fixture's plan from the registered planner for every case", () => {
		const planner = getModelPlanner();
		expect(planner, "build the addon (yarn build:rust)").toBeDefined();
		const differ = readLines().filter((line) => {
			const plan = json(planner!.plan("retry", line.input as never));
			return JSON.stringify(plan) !== JSON.stringify(line.plan);
		});
		expect(differ.map((line) => line.case)).toEqual([]);
	});
});
