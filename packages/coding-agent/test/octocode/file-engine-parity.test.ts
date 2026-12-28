import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
	applyEditsToNormalizedContent,
	applyReplacementsToOriginal,
	findAllEditOccurrences,
	normalizeToLF,
} from "../../src/core/tools/edit-diff.ts";
import { ENGINE_CASES } from "./file-engine-cases.ts";

/**
 * The edit engine's results for `ENGINE_CASES`, recorded in `crates/octocode-core-tools/fixtures/edit-engine.json` by
 * the engine TypeScript ran before the engine moved to Rust, and replayed through the binding here and in Rust
 * (`octocode-core-tools` `engine_parity`). They are the contract: rewrite them only for a deliberate change of the
 * engine's text, with `WRITE_ENGINE_FIXTURE=1`, and review the diff.
 */
const FIXTURE = path.resolve(import.meta.dirname, "../../../../crates/octocode-core-tools/fixtures/edit-engine.json");

function run(original: string, edits: { oldText: string; newText: string; replaceAll?: boolean }[], file: string) {
	const normalized = normalizeToLF(original);
	const occurrences = edits.map(({ oldText }) => findAllEditOccurrences(normalized, normalizeToLF(oldText)));
	try {
		const { baseContent, newContent, replacements } = applyEditsToNormalizedContent(normalized, edits, file);
		return {
			occurrences,
			baseContent,
			newContent,
			replacements: replacements.map(({ matchIndex, matchLength, newText }) => ({ matchIndex, matchLength, newText })),
			written: applyReplacementsToOriginal(original, replacements),
		};
	} catch (error) {
		return { occurrences, error: (error as Error).message };
	}
}

describe("edit engine parity fixture", () => {
	it("matches crates/octocode-core-tools/fixtures/edit-engine.json", () => {
		const fixture = JSON.parse(fs.readFileSync(FIXTURE, "utf8")) as { name: string }[];
		expect(fixture.map(({ name }) => name)).toEqual(ENGINE_CASES.map(({ name }) => name));
		const produced = ENGINE_CASES.map((c) => ({ ...c, result: run(c.original, c.edits, c.path ?? "f.ts") }));
		if (process.env.WRITE_ENGINE_FIXTURE === "1")
			fs.writeFileSync(FIXTURE, `${JSON.stringify(produced, null, "\t")}\n`);
		expect(produced).toEqual(fixture);
	});
});
