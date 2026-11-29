import { describe, expect, it } from "vitest";
import { type Candidate, freshness, fuse, RRF_K } from "../../src/octocode/history/fuse.ts";
import { renderFused } from "../../src/octocode/history/fused-page.ts";

const NOW = Date.parse("2026-11-29T00:00:00Z");
const DAY = 86_400_000;
const hit = (store: Candidate["store"], key: string, extra: Partial<Candidate> = {}): Candidate => ({
	store,
	key,
	title: key,
	lines: [],
	text: `unique text of ${key}`,
	...extra,
});

describe("reciprocal rank fusion", () => {
	it("scores 1 / (k + rank) and adds the lists that hold the same key", () => {
		const out = fuse([[hit("archive", "a"), hit("archive", "b")], [hit("backlog", "b")]], NOW);
		const b = out.find((entry) => entry.candidate.key === "b")!;
		expect(b.score).toBeCloseTo(1 / (RRF_K + 2) + 1 / (RRF_K + 1), 12);
		expect(b.stores).toEqual(["archive", "backlog"]);
		expect(out.map((entry) => entry.candidate.key)).toEqual(["b", "a"]);
	});

	it("merges the same entry found by two stores, and keeps the anchored wording", () => {
		const out = fuse(
			[[hit("archive", "entry:s/e1")], [hit("transcript", "entry:s/e1", { id: "transcript:s/e1" })]],
			NOW,
		);
		expect(out).toHaveLength(1);
		expect(out[0].candidate.id).toBe("transcript:s/e1");
	});

	it("collapses near-duplicate text into the better hit and counts it", () => {
		const same = { text: "The queue worker retries three times, then parks the job." };
		const out = fuse(
			[
				[
					hit("summary", "x", same),
					hit("summary", "y", { text: "the queue worker retries THREE times then parks the job" }),
				],
			],
			NOW,
		);
		expect(out.map((entry) => [entry.candidate.key, entry.similar])).toEqual([["x", 1]]);
	});

	it("breaks a tie by store, then by the fresher hit of one store, then by key", () => {
		const tie = fuse([[hit("summary", "s")], [hit("transcript", "t")], [hit("memory", "m")]], NOW);
		expect(tie.map((entry) => entry.candidate.key)).toEqual(["t", "s", "m"]);
		const fresh = fuse(
			[[hit("backlog", "old", { time: NOW - 400 * DAY })], [hit("backlog", "new", { time: NOW - DAY })]],
			NOW,
		);
		expect(fresh.map((entry) => entry.candidate.key)).toEqual(["new", "old"]);
	});

	it("lets a fresh hit pass a stale one a rank above it, never one far ahead", () => {
		const old = NOW - 400 * DAY;
		const near = fuse([[hit("transcript", "stale", { time: old }), hit("transcript", "fresh", { time: NOW })]], NOW);
		expect(near.map((entry) => entry.candidate.key)).toEqual(["fresh", "stale"]);
		const far = [
			hit("transcript", "stale", { time: old }),
			...Array.from({ length: 5 }, (_, at) => hit("transcript", `mid${at}`, { time: old })),
			hit("transcript", "fresh", { time: NOW }),
		];
		expect(fuse([far], NOW)[0].candidate.key).toBe("stale");
	});

	it("takes the freshness of the anchored hit that replaces an unanchored one", () => {
		const out = fuse(
			[[hit("archive", "entry:s/e1")], [hit("transcript", "entry:s/e1", { id: "transcript:s/e1", time: NOW })]],
			NOW,
		);
		expect(out[0]).toMatchObject({ candidate: { id: "transcript:s/e1" }, fresh: 1 });
	});

	it("ages each kind at its own rate, and a memory never ages", () => {
		expect(freshness("transcript", NOW - 30 * DAY, NOW)).toBeCloseTo(0.5, 2);
		expect(freshness("summary", NOW - 30 * DAY, NOW)).toBeGreaterThan(freshness("transcript", NOW - 30 * DAY, NOW));
		expect(freshness("memory", NOW - 900 * DAY, NOW)).toBe(1);
		expect(freshness("backlog", undefined, NOW)).toBe(0);
	});

	it("pages in one stable order with continuing ranks", () => {
		const list = Array.from({ length: 45 }, (_, at) => hit("archive", `k${String(at).padStart(2, "0")}`));
		const hits = fuse([list], NOW);
		const pages = [1, 2, 3].map((page) => renderFused(hits, page));
		expect(pages.map((page) => page.pages)).toEqual([3, 3, 3]);
		const headings = pages.flatMap((page) => [...page.text.matchAll(/^## (\d+)\. .* · (k\d+)$/gm)]);
		expect(headings.map((match) => Number(match[1]))).toEqual(Array.from({ length: 45 }, (_, at) => at + 1));
		expect(headings.map((match) => match[2])).toEqual(list.map((entry) => entry.key));
		expect(renderFused(hits, 9).page).toBe(3);
	});

	describe("near-duplicate collapse", () => {
		const words = (from: number, count: number) => Array.from({ length: count }, (_, at) => `word${from + at}`);
		const base = words(0, 120).join(" ");

		it("collapses passages that differ in a few words, wherever the difference falls", () => {
			const early = base.replace("word3", "changed").replace("word5", "other");
			const late = base.replace("word110", "tail").replace("word118", "end");
			const out = fuse(
				[
					[
						hit("archive", "a", { text: base }),
						hit("archive", "b", { text: early }),
						hit("summary", "c", { text: late }),
					],
				],
				NOW,
			);
			expect(out.map((entry) => [entry.candidate.key, entry.similar])).toEqual([["a", 2]]);
		});

		it("keeps passages that share a long opening but differ in the rest", () => {
			const opening = words(0, 40).join(" ");
			const one = `${opening} ${words(1000, 80).join(" ")}`;
			const two = `${opening} ${words(2000, 80).join(" ")}`;
			const out = fuse([[hit("archive", "a", { text: one }), hit("archive", "b", { text: two })]], NOW);
			expect(out.map((entry) => entry.candidate.key)).toEqual(["a", "b"]);
		});

		it("never collapses distinct short texts, and stays cheap on many long hits", () => {
			const short = fuse([[hit("memory", "x", { text: "use yarn" }), hit("memory", "y", { text: "use npm" })]], NOW);
			expect(short).toHaveLength(2);
			const many = Array.from({ length: 400 }, (_, at) =>
				hit("archive", `k${at}`, { text: words(at * 150, 400).join(" ") }),
			);
			const started = performance.now();
			expect(fuse([many], NOW)).toHaveLength(400);
			expect(performance.now() - started).toBeLessThan(2000);
		});
	});
});
