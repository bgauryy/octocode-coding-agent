import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { openAgentDb } from "../../src/storage/database.ts";
import {
	headerInContext,
	injectedIds,
	MEMORY_HEADER,
	MEMORY_HEADER_AGAIN,
	MEMORY_MESSAGE_TYPE,
	selectInjection,
	TOTAL_BUDGET,
	unchangedIds,
} from "../../src/octocode/memory/inject.ts";
import { MemoryStore } from "../../src/octocode/memory/store.ts";
import { tmp } from "./helpers.ts";

/** Notes about other things, so the words of a query are not common to the whole store. */
function fillers(store: MemoryStore): void {
	for (let i = 0; i < 30; i++)
		store.set({ title: `Filler wq${i}a wq${i}b`, body: `wq${i}c wq${i}d wq${i}e`, author: "test" });
}

describe("bounded memory retrieval", () => {
	it.each([true, false])("counts eligible words toward the recall query limit (FTS: %s)", (fts) => {
		const db = openAgentDb(path.join(tmp(), "memory.sqlite"));
		try {
			const store = new MemoryStore({ ...db, fts }, "repo-a");
			const memory = store.set({ title: "PostgreSQL rollback", author: "test" }).memory;
			const search = vi.spyOn(store, "search");
			const shortWords = Array.from(
				{ length: 32 },
				(_, index) => `${index < 26 ? "x" : "y"}${String.fromCharCode(97 + (index % 26))}`,
			).join(" ");
			const injection = selectInjection(store, {
				query: `${shortWords} postgresql rollback`,
				scope: "all",
				seen: new Set(),
				topK: 5,
			});
			expect(injection?.ids).toEqual([memory.id]);
			expect(search.mock.calls[0][0]).toBe("postgresql rollback");
		} finally {
			db.close();
		}
	});

	it.each([true, false])("finds unseen memories beyond the usual retrieval window (FTS: %s)", (fts) => {
		const db = openAgentDb(path.join(tmp(), "memory.sqlite"));
		const store = new MemoryStore({ ...db, fts }, "repo-a");
		try {
			for (const word of ["alpha", "bravo", "charlie", "delta", "echo"]) {
				store.set({ title: `Rewind checkpoints ${word}`, author: "test" });
			}
			const ranked = store.search("rewind", "all", 20);
			expect(ranked).toHaveLength(5);
			const unseen = ranked.at(-1)!;
			const seen = new Set(ranked.slice(0, -1).map((memory) => memory.id));
			expect(selectInjection(store, { query: "rewind checkpoints", scope: "all", seen, topK: 1 })?.ids).toEqual([
				unseen.id,
			]);
		} finally {
			db.close();
		}
	});

	it("keeps the retrieval limit independent of memories already seen", () => {
		const db = openAgentDb(path.join(tmp(), "memory.sqlite"));
		try {
			const store = new MemoryStore(db, "repo-a");
			const search = vi.spyOn(store, "search");
			selectInjection(store, {
				query: "rewind checkpoints",
				scope: "all",
				seen: new Set(Array.from({ length: 10_000 }, (_, i) => i)),
				topK: 5,
			});
			expect(search.mock.calls[0][2]).toBeLessThanOrEqual(15);
		} finally {
			db.close();
		}
	});
});

describe("relevance filtering of injected hits", () => {
	it("fetches more hits than topK, so irrelevant top hits do not crowd out a relevant one", () => {
		const db = openAgentDb(path.join(tmp(), "memory.sqlite"));
		try {
			const store = new MemoryStore(db, "repo-a");
			// One matched body word is not relevant; two title words are. The two body-only memories rank above the title match.
			const noise = ["alpha", "bravo"].map(
				(word) => store.set({ title: `Note ${word}`, body: "rewind", keywords: word, author: "test" }).memory,
			);
			const wanted = store.set({ title: "Rewind checkpoints rule", keywords: "misc", author: "test" }).memory;
			const ranked = [...noise, wanted].map((memory, index) => ({ ...memory, score: 3 - index }));
			vi.spyOn(store, "search").mockImplementation((_query, _scope, limit = 10) => ranked.slice(0, limit));
			const injection = selectInjection(store, { query: "rewind checkpoints", scope: "all", seen: new Set(), topK: 1 });
			expect(injection?.ids).toEqual([wanted.id]);
		} finally {
			db.close();
		}
	});
});

describe("notes beyond one injection", () => {
	it("takes at most topK notes at a time and reaches the others once those were seen", () => {
		const db = openAgentDb(path.join(tmp(), "memory.sqlite"));
		try {
			const store = new MemoryStore(db, "repo-a");
			// Few enough that their words stay uncommon in the store (`contentWords`).
			const names = ["alpha", "bravo", "charlie", "delta", "echo"];
			fillers(store);
			const ids = names.map(
				(name, i) =>
					store.set(
						{ title: `Parquet exporter rule ${name}`, body: `${name} ${name}x ${name}y ${name}z`, author: "test" },
						1000 + i,
					).memory.id,
			);
			const seen = new Set<number>();
			for (let round = 0; round < 10 && seen.size < ids.length; round++) {
				const next = selectInjection(store, { query: "parquet exporter rule", scope: "all", seen, topK: 2 });
				if (!next) break;
				expect(next.ids.length).toBeLessThanOrEqual(2);
				expect(next.content).not.toMatch(/did not fit/);
				for (const id of next.ids) seen.add(id);
			}
			expect([...seen].sort((x, y) => x - y)).toEqual(ids);
		} finally {
			db.close();
		}
	});
});

describe("injected ids across a compaction", () => {
	it("keeps the ids injected from the compaction's first kept entry on", () => {
		const message = (ids: unknown[]) => ({
			type: "custom_message",
			customType: MEMORY_MESSAGE_TYPE,
			content: "x",
			details: { ids },
		});
		// A compaction keeps the entries from its first kept entry on: injections there are still in context.
		const kept = [
			{ ...message([1]), id: "m1" },
			{ ...message([2]), id: "m2" },
			{ ...message([3]), id: "m3" },
		];
		expect([...injectedIds([...kept, { type: "compaction", firstKeptEntryId: "m2" }, message([4])]).keys()]).toEqual([
			2, 3, 4,
		]);
		// A later compaction counts from its own first kept entry; one whose kept entry is not on the branch drops all.
		expect([
			...injectedIds([
				...kept,
				{ type: "compaction", firstKeptEntryId: "m2" },
				{ ...message([4]), id: "m4" },
				{ type: "compaction", firstKeptEntryId: "m4" },
			]).keys(),
		]).toEqual([4]);
		expect([...injectedIds([...kept, { type: "compaction", firstKeptEntryId: "gone" }]).keys()]).toEqual([]);
	});
});

describe("the injection header", () => {
	const injected = (id: string, content: string, ids: number[]) => ({
		type: "custom_message",
		customType: MEMORY_MESSAGE_TYPE,
		id,
		content,
		details: { ids },
	});

	it("states the caveat whole once per branch, then points at it, and whole again after a compaction dropped it", () => {
		const db = openAgentDb(path.join(tmp(), "memory.sqlite"));
		const store = new MemoryStore(db, "repo-a");
		try {
			const a = store.set({ title: "Rewind keeps checkpoints", author: "test" }).memory;
			const b = store.set({ title: "Parser reads tokens", author: "test" }).memory;
			const c = store.set({ title: "Deploy uses tarball", author: "test" }).memory;
			const select = (query: string, branch: unknown[]) =>
				selectInjection(store, {
					query,
					scope: "all",
					seen: unchangedIds(store, injectedIds(branch)),
					headerInContext: headerInContext(branch),
					topK: 5,
				})!;

			// First injection on the branch: the whole caveat.
			const branch: unknown[] = [];
			const first = select("rewind checkpoints", branch);
			expect(first.ids).toEqual([a.id]);
			expect(first.content.split("\n")[0]).toBe(MEMORY_HEADER);
			branch.push(injected("m1", first.content, first.ids));

			// A later one: the caveat is in context, so the header only points at it. The memory lines are unchanged.
			const second = select("parser tokens", branch);
			expect(second.ids).toEqual([b.id]);
			expect(second.content.split("\n")[0]).toBe(MEMORY_HEADER_AGAIN);
			expect(second.content.split("\n")[1]).toMatch(/"Parser reads tokens"$/);
			branch.push(injected("m2", second.content, second.ids));
			expect(headerInContext(branch)).toBe(true);

			// A compaction that kept only the later injection summarized the caveat away: the next one states it again.
			const keptLater = [...branch, { type: "compaction", firstKeptEntryId: "m2" }];
			expect(headerInContext(keptLater)).toBe(false);
			expect(select("deploy tarball", keptLater).content.split("\n")[0]).toBe(MEMORY_HEADER);
			// One that kept the first injection keeps the caveat in context.
			const keptFirst = [...branch, { type: "compaction", firstKeptEntryId: "m1" }];
			expect(headerInContext(keptFirst)).toBe(true);
			expect(select("deploy tarball", keptFirst).content.split("\n")[0]).toBe(MEMORY_HEADER_AGAIN);
			expect(select("deploy tarball", keptFirst).ids).toEqual([c.id]);
			// One whose kept entry is unknown drops every injection, as the seen ids do.
			const dropped = [...branch, { type: "compaction", firstKeptEntryId: "gone" }];
			expect(headerInContext(dropped)).toBe(false);
			expect(select("deploy tarball", dropped).content.split("\n")[0]).toBe(MEMORY_HEADER);
		} finally {
			db.close();
		}
	});

	it("does not count an injection whose text does not open with the whole caveat", () => {
		expect(headerInContext([])).toBe(false);
		expect(headerInContext([injected("m1", `${MEMORY_HEADER_AGAIN}\nM1 "x"`, [1])])).toBe(false);
		expect(headerInContext([injected("m1", "an older header\nM1", [1])])).toBe(false);
		expect(headerInContext([injected("m1", `${MEMORY_HEADER}\nM1 "x"`, [1])])).toBe(true);
		// Another custom message that quotes the header is not an injection.
		expect(headerInContext([{ type: "custom_message", customType: "other", content: MEMORY_HEADER }])).toBe(false);
	});
});

describe("edited and long memories", () => {
	it("sends a memory again once it was edited after its injection; an injection without versions still counts", () => {
		const db = openAgentDb(path.join(tmp(), "memory.sqlite"));
		try {
			const store = new MemoryStore(db, "repo-a");
			const memory = store.set({ title: "Rewind notes", author: "test" }, 1_000).memory;
			const first = selectInjection(store, { query: "rewind checkpoints", scope: "all", seen: new Set(), topK: 5 })!;
			expect(first.updated).toEqual([1_000]);
			const branch = [
				{
					type: "custom_message",
					customType: MEMORY_MESSAGE_TYPE,
					content: first.content,
					details: { ids: first.ids, updated: first.updated },
				},
			];
			expect(injectedIds(branch)).toEqual(new Map([[memory.id, 1_000]]));
			expect(
				selectInjection(store, {
					query: "rewind checkpoints",
					scope: "all",
					seen: unchangedIds(store, injectedIds(branch)),
					topK: 5,
				}),
			).toBeUndefined();
			store.set({ id: memory.id, title: "Rewind notes", body: "now with a body", author: "test" }, 2_000);
			expect(
				selectInjection(store, {
					query: "rewind checkpoints",
					scope: "all",
					seen: unchangedIds(store, injectedIds(branch)),
					topK: 5,
				})?.ids,
			).toEqual([memory.id]);
			const legacy = [
				{ type: "custom_message", customType: MEMORY_MESSAGE_TYPE, content: "x", details: { ids: [memory.id] } },
			];
			expect(unchangedIds(store, injectedIds(legacy))).toEqual(new Set([memory.id]));
		} finally {
			db.close();
		}
	});

	it("ends a memory line cut for the injection with the call that reads it whole", () => {
		const db = openAgentDb(path.join(tmp(), "memory.sqlite"));
		try {
			const store = new MemoryStore(db, "repo-a");
			const memory = store.set({ title: "Rewind notes", body: "word ".repeat(290), author: "test" }).memory;
			const line = selectInjection(store, {
				query: "rewind checkpoints",
				scope: "all",
				seen: new Set(),
				topK: 5,
			})!.content.split("\n")[1];
			expect(line.length).toBeLessThanOrEqual(600);
			expect(line.endsWith(`…" (memory op=get id=M${memory.id})`)).toBe(true);
		} finally {
			db.close();
		}
	});
});

describe("notes over the budget", () => {
	it("leaves out the notes that do not fit, without cutting any, and brings them once the first were seen", () => {
		const db = openAgentDb(path.join(tmp(), "memory.sqlite"));
		try {
			const store = new MemoryStore(db, "repo-a");
			const names = ["one", "two", "three", "four", "five"];
			fillers(store);
			for (const name of names)
				store.set({ title: `Budget memory ${name}`, body: `${name} ${name}x ${name}y `.repeat(40), author: "test" });
			const injection = selectInjection(store, { query: "budget memory", scope: "all", seen: new Set(), topK: 5 })!;
			expect(injection.ids.length).toBeGreaterThan(0);
			expect(injection.ids.length).toBeLessThan(names.length);
			expect(injection.content.length).toBeLessThanOrEqual(TOTAL_BUDGET);
			expect(injection.content).not.toContain("did not fit");
			// Left-out notes are not recorded as injected, so a later recall still brings them.
			const seen = new Set(injection.ids);
			for (let round = 0; round < names.length && seen.size < names.length; round++) {
				const later = selectInjection(store, { query: "budget memory", scope: "all", seen, topK: 5 })!;
				for (const id of later.ids) seen.add(id);
			}
			expect(seen.size).toBe(names.length);
		} finally {
			db.close();
		}
	});
});
