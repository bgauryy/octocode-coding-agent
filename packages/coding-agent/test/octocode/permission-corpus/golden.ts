import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { caseId } from "./case-id.ts";
import { corpusCases } from "./cases.ts";
import { closeHarnesses, judgeWithReply } from "./harness.ts";
import { restoreCorpusEnvironment, stubCorpusEnvironment } from "./environment.ts";
import { DEFAULT_FACTS, type CorpusCase, type Facts } from "./types.ts";

/**
 * A golden file of decisions with their reply text: what the TypeScript judge decided and said for a family before Rust
 * took the decision over (`crates/octocode-core-policy/fixtures/golden/<file>`), with a real folder written `{ROOT}`. The
 * product path (the judge asking the Rust addon) must reproduce every decision, its reason code and the exact reply, the
 * decision corpus must still record the same, and the Rust judge replays the file (`decision_corpus.rs`).
 *
 * `OCTOCODE_TEST_RECORD_GOLDEN=1` writes the file from the path the suite runs. It was recorded once, from the TypeScript
 * rule, before it moved, and is regenerated only when a rule changes on purpose; with `OCTOCODE_TEST_RECORD_ONLY` set to
 * a piece of a command, only the cases that contain it are recorded again and the others keep their lines.
 */

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "../../../../../crates/octocode-core-policy/fixtures");
const RECORD = process.env.OCTOCODE_TEST_RECORD_GOLDEN === "1";
const ONLY = process.env.OCTOCODE_TEST_RECORD_ONLY;

interface Golden {
	id: string;
	step: CorpusCase["step"];
	area: string;
	tool: string;
	input: Record<string, unknown>;
	facts: Partial<Facts>;
	layout?: string;
	decision: string;
	decidedBy: string;
	code?: string;
	reply?: string;
}

const factsOf = (one: CorpusCase): Partial<Facts> =>
	Object.fromEntries(
		Object.entries(one.facts).filter(
			([name, value]) => JSON.stringify(value) !== JSON.stringify(DEFAULT_FACTS[name as keyof Facts]),
		),
	);

const read = (file: string): Golden[] =>
	existsSync(file)
		? readFileSync(file, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line) as Golden)
		: [];

export function goldenSuite(options: {
	title: string;
	/** The file under `fixtures/golden/`. */
	file: string;
	chosen: (one: CorpusCase) => boolean;
	/** At least this many cases are pinned. */
	minimum: number;
}): void {
	const path = join(FIXTURES, "golden", options.file);
	const byId = new Map(
		corpusCases()
			.filter(options.chosen)
			.map((one) => [caseId(one), one]),
	);

	beforeAll(() => {
		stubCorpusEnvironment();
	});

	afterAll(async () => {
		await closeHarnesses();
		restoreCorpusEnvironment();
	});

	describe(options.title, () => {
		if (RECORD) {
			it("records the golden file", { timeout: 3_600_000 }, async () => {
				const out: string[] = [];
				const kept = new Map(read(path).map((one) => [one.id, JSON.stringify(one)]));
				for (const [id, one] of byId) {
					const command = typeof one.input.command === "string" ? one.input.command : "";
					if (ONLY !== undefined && kept.has(id) && !command.includes(ONLY)) {
						out.push(kept.get(id) as string);
						continue;
					}
					const { judged, reply } = await judgeWithReply(one);
					out.push(
						JSON.stringify({
							id,
							step: one.step,
							area: one.area,
							tool: one.tool,
							input: one.input,
							facts: factsOf(one),
							...(one.layout ? { layout: one.layout } : {}),
							...judged,
							...(reply === undefined ? {} : { reply }),
						} satisfies Golden),
					);
				}
				writeFileSync(path, `${out.join("\n")}\n`);
			});
			return;
		}
		const golden = read(path);

		it("keep every golden case in the corpus with the layout and facts it was recorded under", () => {
			expect(golden.length).toBeGreaterThanOrEqual(options.minimum);
			expect(golden.length).toBe(byId.size);
			for (const one of golden) {
				const found = byId.get(one.id);
				expect(found, `${one.id} is no longer a corpus case`).toBeDefined();
				expect({ tool: found?.tool, input: found?.input, layout: found?.layout }).toEqual({
					tool: one.tool,
					input: one.input,
					layout: one.layout,
				});
				expect(factsOf(found as CorpusCase)).toEqual(one.facts);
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
		}, 3_600_000);
	});
}
