import type { Corpus } from "./corpus.ts";

/**
 * A store adapter runs one query through the store's current public search (the tool an agent calls) and returns
 * corpus keys, best first. A later phase (federated recall, embeddings) adds an adapter with the same shape and a
 * name that gold labels use, or maps its own store ids to keys the same way.
 */
export interface StoreAdapter {
	name: string;
	search(corpus: Corpus, text: string): Promise<string[]>;
}

const WHY = { reason: "recall eval" };
const STATES = ["backlog", "todo", "ongoing", "done", "closed"];

const reverse = (map: ReadonlyMap<string, string>): Map<string, string> =>
	new Map([...map].map(([key, id]) => [id, key]));
const unique = (list: string[]): string[] => [...new Set(list)];
const keysOf = (ids: string[], map: ReadonlyMap<string, string>): string[] =>
	ids.map((id) => reverse(map).get(id) ?? `?${id}`);

/** Archive passages by BM25 (`archive keywords`, session history); one entry per session, in rank order. */
export const archiveKeywords: StoreAdapter = {
	name: "archive",
	async search(corpus, text) {
		const out = await corpus.tool("archive", { ...WHY, keywords: text, source: "sessions" });
		const sessions = [...out.text.matchAll(/^## \d+\. score [\d.]+ · \S+ · (\S+) /gm)].map((m) => m[1]);
		return keysOf(unique(sessions), corpus.archiveId);
	},
};

/** Compaction summary rows (`archive source=compactions keywords`): the matching rows listed before the passages. */
export const compactionSummaries: StoreAdapter = {
	name: "summary",
	async search(corpus, text) {
		const out = await corpus.tool("archive", { ...WHY, keywords: text, source: "compactions" });
		return keysOf(unique([...out.text.matchAll(/^(compaction:\S+)$/gm)].map((m) => m[1])), corpus.archiveId);
	},
};

const escape = (word: string): string => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Full transcripts (`archive query`, a regex over mirrored tool calls and results): the words of the query, OR-ed. */
export const transcriptRegex: StoreAdapter = {
	name: "transcript",
	async search(corpus, text) {
		const words = text.split(/\s+/).filter((word) => word.length >= 3);
		const out = await corpus.tool("archive", { ...WHY, query: words.map(escape).join("|"), source: "sessions" });
		const sessions = [...out.text.matchAll(/^- transcript:([^/\s]+)\//gm)].map((m) => m[1]);
		return keysOf(unique(sessions), corpus.archiveId);
	},
};

/** The `memory` tool: `get` for an `M<n>` id, ranked `keywords` search otherwise. */
export const memoryKeywords: StoreAdapter = {
	name: "memory",
	async search(corpus, text) {
		const byId = /^M\d+$/.test(text);
		const out = await corpus.tool(
			"memory",
			byId ? { ...WHY, op: "get", id: text } : { ...WHY, op: "search", keywords: text },
		);
		const ids = byId ? [text] : [...out.text.matchAll(/^(M\d+)$/gm)].map((m) => m[1]);
		return keysOf(ids, corpus.memoryId);
	},
};

/** The `backlogPlan` list: `ids` for a `B<n>`, the whole-string `query` otherwise, over every state. */
export const backlogList: StoreAdapter = {
	name: "backlog",
	async search(corpus, text) {
		const byId = /^B\d+$/.test(text);
		const out = await corpus.tool("backlogPlan", {
			...WHY,
			op: "list",
			...(byId ? { ids: [text] } : { query: text }),
			states: STATES,
		});
		return keysOf(unique([...out.text.matchAll(/^(B\d+) /gm)].map((m) => m[1])), corpus.backlogId);
	},
};

/**
 * The fused recall (`archive keywords`, source all): every store in one ranking. Each hit maps to the corpus key's
 * store id: a `B<n>` or `M<n>` id, a summary's `compaction:` id, or the session of an archive passage or transcript hit.
 */
export const fusedRecall: StoreAdapter = {
	name: "fused",
	async search(corpus, text) {
		const out = await corpus.tool("archive", { ...WHY, keywords: text, source: "all", limit: 50 });
		const ids = [...out.text.matchAll(/^## \d+\. score [\d.]+ · (\S+) (?:·|\()([^\n]*)$/gm)].map((m) => {
			const head = m[1];
			if (/^B\d+$/.test(head)) return reverse(corpus.backlogId).get(head) ?? `?${head}`;
			if (/^M\d+$/.test(head)) return reverse(corpus.memoryId).get(head) ?? `?${head}`;
			if (head.startsWith("compaction:")) return reverse(corpus.archiveId).get(head) ?? `?${head}`;
			const session = /\b(sess\d+)\b/.exec(`${head} ${m[2]}`)?.[1] ?? head;
			return reverse(corpus.archiveId).get(session) ?? `?${session}`;
		});
		return unique(ids);
	},
};

export const ADAPTERS: StoreAdapter[] = [
	archiveKeywords,
	compactionSummaries,
	transcriptRegex,
	memoryKeywords,
	backlogList,
	fusedRecall,
];
