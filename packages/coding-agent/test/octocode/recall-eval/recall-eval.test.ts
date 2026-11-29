import fs from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ADAPTERS } from "./adapters.ts";
import { buildCorpus, type Corpus } from "./corpus.ts";
import { QUERIES } from "./queries.ts";
import {
	belowFloors,
	floorsFrom,
	formatTable,
	groupMetrics,
	type Floors,
	type Outcome,
	coverRank,
	rankOf,
} from "./score.ts";

const FLOORS = path.join(import.meta.dirname, "floors.json");

let corpus: Corpus;
beforeAll(async () => {
	corpus = await buildCorpus();
}, 60_000);
afterAll(() => corpus?.dispose());

describe("recall eval", () => {
	it("has at least 40 labeled queries with gold keys that exist in the corpus", () => {
		expect(QUERIES.length).toBeGreaterThanOrEqual(40);
		expect(new Set(QUERIES.map((query) => query.name)).size).toBe(QUERIES.length);
		const known = new Set([...corpus.archiveId.keys(), ...corpus.memoryId.keys(), ...corpus.backlogId.keys()]);
		for (const query of QUERIES)
			for (const keys of Object.values(query.gold))
				for (const key of keys ?? []) expect(known, `${query.name}: ${key}`).toContain(key);
	});

	it("scores every store at or above its recorded floor", async () => {
		const outcomes: Outcome[] = [];
		for (const query of QUERIES) {
			const text = typeof query.text === "function" ? query.text(corpus) : query.text;
			for (const adapter of ADAPTERS) {
				const gold = query.gold[adapter.name as keyof typeof query.gold];
				if (!gold) continue;
				const started = performance.now();
				const returned = await adapter.search(corpus, text);
				const ms = performance.now() - started;
				outcomes.push({
					query: query.name,
					class: query.class,
					store: adapter.name,
					rank: (adapter.name === "fused" ? coverRank : rankOf)(returned, gold),
					ms,
				});
			}
		}
		const metrics = groupMetrics(outcomes);
		process.stderr.write(
			`\nrecall eval: ${QUERIES.length} queries, ${outcomes.length} store runs\n${formatTable(metrics)}\n`,
		);
		if (process.env.RECALL_EVAL_UPDATE === "1") {
			fs.writeFileSync(FLOORS, `${JSON.stringify(floorsFrom(metrics), null, "\t")}\n`);
			return;
		}
		const floors = JSON.parse(fs.readFileSync(FLOORS, "utf8")) as Floors;
		expect(belowFloors(metrics, floors)).toEqual([]);
	}, 120_000);

	it("fused recall returns all of a cross-store answer in the top five more often than any single store", async () => {
		const queries = QUERIES.filter((query) => query.gold.fused);
		let fused = 0;
		let single = 0;
		for (const query of queries) {
			const text = typeof query.text === "function" ? query.text(corpus) : query.text;
			const gold = query.gold.fused!;
			const ranks = await Promise.all(
				ADAPTERS.map(async (adapter) => coverRank(await adapter.search(corpus, text), gold)),
			);
			const own = ranks[ADAPTERS.findIndex((adapter) => adapter.name === "fused")];
			if (own !== null && own <= 5) fused++;
			if (ranks.some((rank, at) => ADAPTERS[at].name !== "fused" && rank !== null && rank <= 5)) single++;
		}
		process.stderr.write(
			`\ncross-store hit@5 (all gold in the top 5): fused ${fused}/${queries.length}, best single store ${single}/${queries.length}\n`,
		);
		expect(fused).toBeGreaterThan(single);
	}, 120_000);
});
