import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeSharedAgentDb } from "../../../db/src/api.ts";
import { CANDIDATE_TAG, QUARANTINE_TAG } from "../../src/octocode/memory/file/candidate-tags.ts";
import { listCandidates } from "../../src/octocode/memory/file/candidates.ts";
import { getMemory, readMemories } from "../../src/octocode/memory/reads.ts";
import { rankNotes } from "../../src/octocode/memory/note-search.ts";
import { memoryStore, type MemoryStore } from "../../src/octocode/memory/store.ts";
import { tmp } from "./helpers.ts";

let store: MemoryStore;

beforeEach(() => {
	const root = tmp("memhyg-");
	const cwd = path.join(root, "repo");
	fs.mkdirSync(cwd, { recursive: true });
	vi.stubEnv("OCTOCODE_HOME", path.join(root, "home"));
	vi.stubEnv("OCTOCODE_AGENT_DB", path.join(root, "agent.db"));
	store = memoryStore(cwd);
});
afterEach(() => {
	closeSharedAgentDb();
	vi.unstubAllEnvs();
});

const add = (title: string, keywords = "") =>
	store.addMerged({ scope: "project", title, body: "zebra crossing rule", keywords, author: "agent" });

describe("candidates and retired notes stay out of ordinary reads", () => {
	it("hides memory-candidate, quarantined and retired notes from list, search, count and review", async () => {
		const saved = add("Saved zebra note");
		const candidate = add("Candidate zebra lesson", CANDIDATE_TAG);
		const quarantined = add("Quarantined zebra lesson", QUARANTINE_TAG);
		const retired = add("Retired zebra note");
		store.retire(retired.id, "unused");

		expect(store.list("all").map((memory) => memory.id)).toEqual([saved.id]);
		expect(store.count("all")).toBe(1);
		expect(store.search("zebra").map((hit) => hit.id)).toEqual([saved.id]);
		expect((await rankNotes(store, { keywords: "zebra", scope: "all" })).map((hit) => hit.memory.id)).toEqual([
			saved.id,
		]);
		expect(store.review(1, "all", 10, Date.now() + 1000).map((memory) => memory.id)).toEqual([saved.id]);
		const tool = await readMemories(store, { op: "search", keywords: "zebra" });
		expect(tool.hits).toBe(1);
		expect(tool.text).not.toContain("Candidate zebra");
		const scanned = await readMemories(store, { op: "list" });
		expect(scanned.hits).toBe(1);

		// The queue itself, and a get by id, still see them.
		expect(listCandidates(store).map((memory) => memory.id)).toEqual([quarantined.id, candidate.id]);
		expect(store.get(retired.id)?.title).toBe("Retired zebra note");
	});
});

describe("use_count", () => {
	it("is unchanged by search and list, and rises on get", async () => {
		const note = add("Saved zebra note");
		await readMemories(store, { op: "search", keywords: "zebra" });
		await readMemories(store, { op: "search", query: "zebra" });
		await readMemories(store, { op: "list" });
		expect(store.get(note.id)?.useCount).toBe(0);
		await getMemory(store, `M${note.id}`);
		expect(store.get(note.id)?.useCount).toBe(1);
	});
});
