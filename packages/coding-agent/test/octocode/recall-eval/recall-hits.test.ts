import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { archiveIndex, openArchiveIndex } from "../../../../db/src/api.ts";
import { parseKeywords } from "../../../src/octocode/history/rank/terms.ts";
import { closeArchiveIndex } from "../../../src/octocode/history/index/client.ts";
import { agentDbPath, archiveIndexDbPath } from "../../../src/storage/state-paths.ts";
import { buildCorpus, type Corpus } from "./corpus.ts";
import { SEGMENTS } from "./corpus-data.ts";

const WHY = { reason: "recall hits" };

let corpus: Corpus;
let indexedBeforeAnySearch: string[] = [];
/** For each distinctive word, how many passages the index holds with it, read with no search having run. */
const indexedPassages = new Map<string, number>();
const DISTINCTIVE = ["busyTimeoutMs", "lazyMarkdown", "refreshSessionToken"];
beforeAll(async () => {
	corpus = await buildCorpus();
	// No search has run: whatever the index holds was put there when each segment was written.
	await closeArchiveIndex();
	const index = openArchiveIndex(archiveIndexDbPath(agentDbPath(process.env)));
	try {
		const files = archiveIndex.files(index.db);
		indexedBeforeAnySearch = files.map((file) => file.path);
		for (const word of DISTINCTIVE)
			indexedPassages.set(
				word,
				archiveIndex.termCounts(
					index.db,
					parseKeywords(word).terms,
					files.map((file) => file.id),
				).length,
			);
	} finally {
		index.close();
	}
}, 60_000);
afterAll(() => corpus?.dispose());

describe("archive keywords over transcripts and summaries", () => {
	it("indexes every archive segment when compaction writes it, before any search or startup sync", () => {
		const segments = indexedBeforeAnySearch.filter((file) => /\/\d+-[^/]*\.md$/.test(file));
		expect(segments.length).toBeGreaterThanOrEqual(SEGMENTS.length);
		// The passages are in the index itself: a ranked search would find them without syncing first.
		for (const word of DISTINCTIVE) expect(indexedPassages.get(word), word).toBeGreaterThan(0);
	});

	it("returns a transcript hit with an anchor that archive get resolves to the entry", async () => {
		const found = await corpus.tool("archive", {
			...WHY,
			keywords: "ENOSPC no space left on device",
			source: "sessions",
		});
		const anchor = /transcript:[^\s/]+\/\S+/.exec(found.text)?.[0];
		expect(anchor, found.text).toBeDefined();
		expect(found.text).toContain(corpus.sessionOf.get("tr-enospc") ?? corpus.archiveId.get("tr-enospc")!);
		const entry = await corpus.tool("archive", { ...WHY, op: "get", id: anchor });
		expect(entry.text).toContain("ENOSPC");
	});

	it("returns a compaction summary hit with an id that archive get resolves", async () => {
		const found = await corpus.tool("archive", { ...WHY, keywords: "advisory locks queue lease", source: "sessions" });
		const id = /compaction:[^\s]+/.exec(found.text)?.[0];
		expect(id, found.text).toBe(corpus.archiveId.get("sum-queue"));
		const record = await corpus.tool("archive", { ...WHY, op: "get", id });
		expect(record.text).toContain("lease");
	});

	it("finds the session that touched a file by name, folder and full path, ranked", async () => {
		const session = corpus.archiveId.get("tr-read")!;
		for (const keywords of [
			"queue-worker.ts",
			"services/ledger-sync/",
			"services/ledger-sync/src/dispatch/queue-worker.ts",
		]) {
			const found = await corpus.tool("archive", { ...WHY, keywords, source: "sessions" });
			expect(found.text, keywords).toContain(session);
			expect(/^## 1\. .*$/m.exec(found.text)?.[0], keywords).toContain(session);
		}
	});

	it("ranks summaries by relevance in source compactions, with stemming", async () => {
		const found = await corpus.tool("archive", { ...WHY, keywords: "invoices cutoff", source: "compactions" });
		const ids = [...found.text.matchAll(/^(compaction:\S+)$/gm)].map((match) => match[1]);
		expect(ids[0]).toBe(corpus.archiveId.get("sum-billing"));
	});

	it("matches summaries by stem and ranks the denser one first (instr matched substrings in recency order)", async () => {
		const found = await corpus.tool("archive", { ...WHY, keywords: "loading bundles", source: "compactions" });
		const ids = [...found.text.matchAll(/^(compaction:\S+)$/gm)].map((match) => match[1]);
		expect(ids[0]).toBe(corpus.archiveId.get("sum-i18n"));
	});
});
