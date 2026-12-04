import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { caseId } from "./case-id.ts";
import { corpusCases } from "./cases.ts";
import { restoreCorpusEnvironment, stubCorpusEnvironment } from "./environment.ts";
import { closeHarnesses, judgeCase } from "./harness.ts";
import { decidableHere, volumeFoldsCase } from "./layout.ts";
import { type CorpusCase, DEFAULT_FACTS, type Facts } from "./types.ts";

export const DECISIONS = join(
	dirname(fileURLToPath(import.meta.url)),
	"../../../../../crates/octocode-core-policy/fixtures/decisions",
);
export const UPDATE = process.env.OCTOCODE_TEST_UPDATE_WIRE_FIXTURES === "1";

/**
 * The decision files that take most of the time, one list per test file, so vitest runs the families in parallel. Every
 * other file is checked by `permission-decision-corpus.test.ts`, so a new file is covered without being listed.
 */
export const SPLIT_FAMILIES = {
	"main-session": ["permission.main-session.ndjson"],
	"read-only-role": ["permission.read-only-role.ndjson"],
	shell: [
		"permission.shell-targets.ndjson",
		"permission.path-read-only-role.ndjson",
		"permission.path-isolated-shell.ndjson",
	],
} as const;
const SPLIT = new Set<string>(Object.values(SPLIT_FAMILIES).flat());

/** Only the facts that differ from `DEFAULT_FACTS`: the replay applies the defaults, and a case reads at a glance. */
const factsDiffering = (facts: Facts): Partial<Facts> =>
	Object.fromEntries(
		Object.entries(facts).filter(
			([name, value]) => JSON.stringify(value) !== JSON.stringify(DEFAULT_FACTS[name as keyof Facts]),
		),
	);

/** The corpus grouped by the decision file each case is recorded in (`<step>.<area>.ndjson`). */
export function decisionFiles(): Map<string, CorpusCase[]> {
	const files = new Map<string, CorpusCase[]>();
	for (const one of corpusCases()) {
		const name = `${one.step}.${one.area}.ndjson`;
		const group = files.get(name);
		if (group) group.push(one);
		else files.set(name, [one]);
	}
	return files;
}

async function lines(group: CorpusCase[]): Promise<string> {
	const out: string[] = [];
	for (const one of group) {
		const judged = await judgeCase(one);
		out.push(
			JSON.stringify({
				id: caseId(one),
				step: one.step,
				area: one.area,
				source: one.source,
				tool: one.tool,
				input: one.input,
				facts: factsDiffering(one.facts),
				...(one.layout ? { layout: one.layout } : {}),
				...(one.volume ? { volume: one.volume } : {}),
				...judged,
			}),
		);
	}
	return `${out.join("\n")}\n`;
}

/**
 * One test per decision file: `names` lists the files this test file owns (undefined: every file no family lists). A file
 * of cases that read the volume's case folding is recorded and checked only where the volume folds case. The file is
 * compared by content: nothing is parsed or diffed unless it differs.
 */
export function decisionFileTests(names?: readonly string[]): void {
	beforeAll(stubCorpusEnvironment);
	afterAll(async () => {
		await closeHarnesses();
		restoreCorpusEnvironment();
	});
	const files = decisionFiles();
	const folds = volumeFoldsCase();
	const wanted = [...files.keys()]
		.filter((name) => (names ? names.includes(name) : !SPLIT.has(name)))
		.filter((name) => (files.get(name) ?? []).every((one) => decidableHere(one, folds)))
		.sort();
	it.each(wanted)("%s matches what the judge decides", { timeout: 1_800_000 }, async (name) => {
		const content = await lines(files.get(name) ?? []);
		const path = join(DECISIONS, name);
		if (UPDATE) {
			mkdirSync(DECISIONS, { recursive: true });
			writeFileSync(path, content);
			return;
		}
		expect(existsSync(path), `${name} is missing: run OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1 on this test`).toBe(true);
		expect(readFileSync(path, "utf8"), `${name} is stale: run OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1 on this test`).toBe(
			content,
		);
	});
}
