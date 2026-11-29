import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeArchiveIndex } from "../../../src/octocode/history/index/client.ts";
import { backfillVectors } from "../../../src/octocode/history/vectors/backfill.ts";
import { REAL_EMBEDDER_ENV, useEmbedder } from "../../../src/octocode/history/vectors/embedder.ts";
import { RECORD_DOC_SOURCES } from "../../../src/octocode/native/tools/archive/record-docs.ts";
import { fusedRecall } from "./adapters.ts";
import { buildCorpus, type Corpus } from "./corpus.ts";
import { fakeEmbedder } from "./fake-embedder.ts";
import { QUERIES, type LabeledQuery } from "./queries.ts";
import { coverRank, rankOf } from "./score.ts";

/**
 * Paraphrase recall before and after semantic recall. "Before" is the word search alone (no embedder); "after" embeds the
 * corpus in the background with a deterministic fake (a concept lexicon, no model, no download) and searches again. With
 * RECALL_EVAL_REAL=1 the real local model embeds instead (the spike's run: it downloads the model once).
 */

const REAL = process.env.RECALL_EVAL_REAL === "1";
const textOf = (query: LabeledQuery, corpus: Corpus): string =>
	typeof query.text === "function" ? query.text(corpus) : query.text;
const goldOf = (query: LabeledQuery): string[] => Object.values(query.gold).flat();

let corpus: Corpus;
beforeAll(async () => {
	if (REAL) process.env[REAL_EMBEDDER_ENV] = "1";
	corpus = await buildCorpus();
}, 60_000);
afterAll(async () => {
	useEmbedder(undefined);
	delete process.env[REAL_EMBEDDER_ENV];
	await closeArchiveIndex();
	corpus?.dispose();
});

interface Tally {
	any5: number;
	all5: number;
	total: number;
	misses: string[];
	/** Queries whose whole gold is in the top five. */
	covered: string[];
}

async function tally(queries: LabeledQuery[], limit = 5): Promise<Tally> {
	const out: Tally = { any5: 0, all5: 0, total: queries.length, misses: [], covered: [] };
	for (const query of queries) {
		const returned = await fusedRecall.search(corpus, textOf(query, corpus));
		const gold = goldOf(query);
		if ((rankOf(returned, gold) ?? Infinity) <= limit) out.any5++;
		else out.misses.push(query.name);
		if ((coverRank(returned, gold) ?? Infinity) <= limit) {
			out.all5++;
			out.covered.push(query.name);
		}
	}
	return out;
}

const PARAPHRASES = QUERIES.filter((query) => query.class === "paraphrase");
const OTHERS = QUERIES.filter((query) => query.class !== "paraphrase" && query.gold.fused);

describe("paraphrase recall with semantic vectors", () => {
	it("raises the fused paraphrase hit@5 and keeps the other fused queries", async () => {
		const before = await tally(PARAPHRASES);
		const othersBefore = await tally(OTHERS);
		const embedder = REAL ? undefined : fakeEmbedder();
		if (embedder) useEmbedder(embedder);
		const filled = await backfillVectors(corpus.cwd, { sources: RECORD_DOC_SOURCES });
		expect(filled.pending).toBe(0);
		expect(filled.embedded).toBeGreaterThan(30);
		const after = await tally(PARAPHRASES);
		const othersAfter = await tally(OTHERS);
		const lost = othersBefore.covered.filter((name) => !othersAfter.covered.includes(name));
		const pct = (n: number, of: number) => `${n}/${of} (${((100 * n) / of).toFixed(0)}%)`;
		process.stderr.write(
			`\nparaphrase eval (${REAL ? "real model" : "fake concept embedder"}), fused recall, ${PARAPHRASES.length} queries\n` +
				`  hit@5 (any gold in top 5): before ${pct(before.any5, before.total)} -> after ${pct(after.any5, after.total)}\n` +
				`  cover@5 (all gold in top 5): before ${pct(before.all5, before.total)} -> after ${pct(after.all5, after.total)}\n` +
				`  missed after: ${after.misses.join(", ") || "none"}\n` +
				`  other fused queries cover@5: before ${othersBefore.all5}/${othersBefore.total} -> after ${othersAfter.all5}/${othersAfter.total} (lost: ${lost.join(", ") || "none"})\n`,
		);
		expect(after.any5).toBeGreaterThan(before.any5);
		expect(after.all5).toBeGreaterThanOrEqual(before.all5);
		expect(othersAfter.all5).toBeGreaterThanOrEqual(othersBefore.all5);
	}, 900_000);
});
