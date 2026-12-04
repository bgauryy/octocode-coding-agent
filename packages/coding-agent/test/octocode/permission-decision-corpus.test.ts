/**
 * Writes the decision corpus (`crates/octocode-core-policy/fixtures/decisions/`): the tool calls the existing permission
 * tests use, each run through the real judge (`permission/judge.ts`, in the order of the Rust `gate-steps` decision)
 * under the facts the case states, and the decision it reached. One line per case, one file per step and area. With
 * `OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1` the files are written; otherwise a file that differs, is missing or is not
 * generated fails. Nothing here depends on the machine: the home folder, the temporary folder and the workspace are fixed
 * names, and a ask is a call that needs a person's yes (no one can answer in the harness). For the families Rust decides
 * alone (git state, an isolated child's file changes, plan-mode tools) the judge here asks the Rust addon, so these files
 * record the product path; `permission-moved-families.test.ts` pins them to a golden file nothing regenerates.
 */

import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { caseId } from "./permission-corpus/case-id.ts";
import { corpusCases } from "./permission-corpus/cases.ts";
import { DECISIONS, decisionFiles, decisionFileTests, UPDATE } from "./permission-corpus/decision-files.ts";
import { LAYOUTS } from "./permission-corpus/path-layouts.ts";
import { shellTables } from "./permission-corpus/shell-tables.ts";

const cases = corpusCases();
const files = decisionFiles();

describe("the permission decision corpus", () => {
	it("has no duplicate ids", () => {
		const ids = cases.map(caseId);
		expect(new Set(ids).size).toBe(ids.length);
		expect(cases.length).toBeGreaterThan(300);
	});

	// The three slowest families have their own test files (`permission-decision-corpus-*.test.ts`) and run in parallel.
	decisionFileTests();

	it("layouts.json holds the folders the path cases need", () => {
		const path = join(DECISIONS, "layouts.json");
		const content = `${JSON.stringify(LAYOUTS, null, "\t")}\n`;
		if (UPDATE) return writeFileSync(path, content);
		expect(existsSync(path), "layouts.json is missing: run OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1 on this test").toBe(
			true,
		);
		expect(
			readFileSync(path, "utf8"),
			"layouts.json is stale: run OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1 on this test",
		).toBe(content);
	});

	it("shell-tables.json holds the lists the TypeScript shell classification reads", () => {
		const path = join(DECISIONS, "../shell-tables.json");
		const content = `${JSON.stringify(shellTables(), null, "\t")}\n`;
		if (UPDATE) return writeFileSync(path, content);
		expect(
			existsSync(path),
			"shell-tables.json is missing: run OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1 on this test",
		).toBe(true);
		expect(
			readFileSync(path, "utf8"),
			"shell-tables.json is stale: run OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1 on this test",
		).toBe(content);
	});

	it("leaves no file that no case writes", () => {
		if (!existsSync(DECISIONS)) return;
		const stale = readdirSync(DECISIONS).filter((name) => name.endsWith(".ndjson") && !files.has(name));
		if (UPDATE) for (const name of stale) rmSync(join(DECISIONS, name));
		else expect(stale, "files no case writes: run OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1 on this test").toEqual([]);
	});
});
