import { expect, it } from "vitest";
import { archiveCandidates } from "../../src/octocode/history/recall-hits.ts";

const heading = (rank: number, file: string, tail: string) =>
	`## ${rank}. score 1.00 · ${file} · s1 (own) · archive · ${tail}`;

it("gives a ranker heading a passage id and dates it from the session's segment", () => {
	const page = [heading(1, "/a/s1/1-x.md", "lines 3–9"), "   3 alpha"].join("\n");
	const segments = [{ n: 1, to: "2026-11-28T00:00:00Z" }];
	const sessions = [{ id: "s1", relation: "own", segments }] as never;
	const { passages } = archiveCandidates([page], sessions);
	expect(passages).toHaveLength(1);
	expect(passages[0].id).toMatch(/^passage:s1\//);
	expect(passages[0].key).toBe("passage:/a/s1/1-x.md:3");
	expect(passages[0].time).toBe(Date.parse("2026-11-28T00:00:00Z"));
});

it("keeps two headings without a line label apart instead of merging them under one key", () => {
	const page = [heading(1, "/a/f.md", "no range"), "x", heading(2, "/a/f.md", "no range"), "y"].join("\n");
	const { passages } = archiveCandidates([page]);
	expect(passages.map((p) => p.key)).toEqual(["passage:/a/f.md:#0", "passage:/a/f.md:#1"]);
	expect(passages.every((p) => !p.key.includes("NaN"))).toBe(true);
});
