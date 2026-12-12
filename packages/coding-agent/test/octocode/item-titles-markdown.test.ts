import { describe, expect, it } from "vitest";
import { withItemTitlesInMarkdown } from "../../src/octocode/render/item-titles.ts";

const known: Record<string, string> = { B793: "Fix every failing test and check", B5: "Other work" };
const titleOf = (ref: string) => known[ref];

describe("withItemTitlesInMarkdown", () => {
	it("titles an ID at its first mention in the whole text only", () => {
		expect(withItemTitlesInMarkdown("B793 is open.\n\nB793 waits on B5.", titleOf)).toBe(
			"B793 “Fix every failing test and check” is open.\n\nB793 waits on B5 “Other work”.",
		);
	});

	it("leaves code spans and fenced blocks as written, and titles the ID outside them", () => {
		const md = "Run `backlog get B793` now.\n```\nB793 in a log\n```\nThen B793.";
		expect(withItemTitlesInMarkdown(md, titleOf)).toBe(
			"Run `backlog get B793` now.\n```\nB793 in a log\n```\nThen B793 “Fix every failing test and check”.",
		);
	});

	it("adds nothing when the writer already put the title after the ID, in any of the usual forms", () => {
		for (const md of [
			"B793 (Fix every failing test…) is open",
			"B793: fix every failing test and check",
			"**B793** — “Fix every failing test and check”",
		])
			expect(withItemTitlesInMarkdown(md, titleOf)).toBe(md);
		// That counts as the first mention: a later bare B793 stays bare.
		expect(withItemTitlesInMarkdown("B793 (Fix every failing test) then B793", titleOf)).toBe(
			"B793 (Fix every failing test) then B793",
		);
	});

	it("leaves unknown IDs and words that only contain an ID alone", () => {
		expect(withItemTitlesInMarkdown("B9 and AB793 and B793x", titleOf)).toBe("B9 and AB793 and B793x");
	});
});
