/**
 * The families Rust decides alone (git state, the file changes of an isolated child, plan-mode tools) through the product
 * path: the judge collects the facts and asks the Rust addon, and renders the reply text for the answer. The golden file
 * (`crates/octocode-core-policy/fixtures/golden/moved-families.ndjson`) holds what the TypeScript judge decided and said
 * before Rust took them over, and nothing here rewrites it: the product path must reproduce every decision, its reason code
 * and the exact reply, and the corpus the decision writer records must still say the same. The Rust judge replays the same
 * file (`decision_corpus.rs`).
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { corpusCases } from "./permission-corpus/cases.ts";
import { closeHarnesses, judgeWithReply } from "./permission-corpus/harness.ts";
import { restoreCorpusEnvironment, stubCorpusEnvironment } from "./permission-corpus/environment.ts";
import { DEFAULT_FACTS, type CorpusCase, type Facts } from "./permission-corpus/types.ts";
import { createHash } from "node:crypto";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "../../../../crates/octocode-core-policy/fixtures");

interface Golden {
	id: string;
	step: CorpusCase["step"];
	area: string;
	tool: string;
	input: Record<string, unknown>;
	facts: Partial<Facts>;
	decision: string;
	decidedBy: string;
	code?: string;
	reply?: string;
}

const lines = (file: string): Golden[] =>
	readFileSync(join(FIXTURES, file), "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as Golden);

const golden = lines("golden/moved-families.ndjson");
const recorded = new Map<string, Golden>();
for (const area of [
	"git-state.shared-tree",
	"git-state.peer-session",
	"permission.file-change",
	"permission.file-patch",
	"permission.isolated-tree",
	"plan-mode.plan-tools",
])
	for (const line of lines(`decisions/${area}.ndjson`)) recorded.set(line.id, line);

const caseId = (one: CorpusCase): string =>
	`${one.step}.${one.area}/${createHash("sha256")
		.update(JSON.stringify([one.step, one.area, one.tool, one.input, one.facts]))
		.digest("hex")
		.slice(0, 12)}`;
const byId = new Map(corpusCases().map((one) => [caseId(one), one]));

beforeAll(() => {
	stubCorpusEnvironment();
});

afterAll(async () => {
	await closeHarnesses();
	restoreCorpusEnvironment();
});

describe("the families Rust decides", () => {
	it("keep every golden case in the corpus with the facts it was recorded under", () => {
		expect(golden.length).toBeGreaterThan(500);
		for (const one of golden) {
			const found = byId.get(one.id);
			expect(found, `${one.id} is no longer a corpus case`).toBeDefined();
			expect({ tool: found?.tool, input: found?.input }).toEqual({ tool: one.tool, input: one.input });
			const facts = Object.fromEntries(
				Object.entries(found?.facts ?? {}).filter(
					([name, value]) => JSON.stringify(value) !== JSON.stringify(DEFAULT_FACTS[name as keyof Facts]),
				),
			);
			expect(facts).toEqual(one.facts);
		}
	});

	it("are recorded in the decision corpus exactly as the golden file has them", () => {
		for (const one of golden) {
			const line = recorded.get(one.id);
			expect(line, one.id).toBeDefined();
			expect({ decision: line?.decision, decidedBy: line?.decidedBy, code: line?.code }, one.id).toEqual({
				decision: one.decision,
				decidedBy: one.decidedBy,
				code: one.code,
			});
		}
	});

	it("are decided by the product path as they were: the class, the step, the reason code and the reply", async () => {
		for (const one of golden) {
			const found = byId.get(one.id);
			if (!found) continue;
			const { judged, reply } = await judgeWithReply(found);
			expect(
				{ decision: judged.decision, decidedBy: judged.decidedBy, code: judged.code, reply },
				`${one.id} ${JSON.stringify(one.input)}`,
			).toEqual({ decision: one.decision, decidedBy: one.decidedBy, code: one.code, reply: one.reply });
		}
	}, 120_000);
});
