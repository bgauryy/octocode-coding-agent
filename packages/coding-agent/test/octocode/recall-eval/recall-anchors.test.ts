import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildCorpus, type Corpus } from "./corpus.ts";

const WHY = { reason: "recall anchors" };
const ID = /^(?:B\d+|M\d+|compaction:\S+|transcript:\S+|archive:\S+|passage:\S+)$/;

let corpus: Corpus;
beforeAll(async () => {
	corpus = await buildCorpus();
}, 60_000);
afterAll(() => corpus?.dispose());

const headings = (text: string) => [...text.matchAll(/^## \d+\. score [\d.]+ · (.*)$/gm)].map((m) => m[1]);
/** The id a heading carries: its first token, or its last ` · ` part when that is an anchor. */
const idOf = (heading: string): string | undefined =>
	heading.split(" · ").flatMap((part) => (ID.test(part.split(" ")[0]) ? [part.split(" ")[0]] : []))[0];

describe("every ranked hit has an id that archive get resolves", () => {
	it.each(["login redirect token", "database locked", "server.ts", "theme flicker"])(
		"%s: each heading names an id, and a passage's id opens the passage with its context",
		async (keywords) => {
			const out = await corpus.tool("archive", { ...WHY, keywords, source: "all", limit: 50 });
			const list = headings(out.text);
			expect(list.length).toBeGreaterThan(0);
			for (const heading of list) {
				const id = idOf(heading);
				expect(id, heading).toBeDefined();
				if (!id?.startsWith("passage:")) continue;
				const got = await corpus.tool("archive", { ...WHY, op: "get", id });
				expect(got.text, id).not.toMatch(/missing|cannot be read|not found/i);
				const lines = /lines (\d+)–(\d+)/.exec(heading);
				expect(got.text, id).toContain(`${Number(lines![1])}│`);
			}
		},
	);

	it("refuses a passage id of another session's file", async () => {
		await expect(corpus.tool("archive", { ...WHY, op: "get", id: "passage:nosuch/1-x.md/3" })).rejects.toThrow(
			/passage/i,
		);
	});
});
