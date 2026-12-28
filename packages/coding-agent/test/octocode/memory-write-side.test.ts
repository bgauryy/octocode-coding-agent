import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeSharedAgentDb } from "../../../db/src/api.ts";
import { applyDbOps } from "../../src/octocode/memory/db-pass/apply.ts";
import { parseDbOps } from "../../src/octocode/memory/db-pass/ops.ts";
import { consolidateDatabase } from "../../src/octocode/memory/db-pass/pass.ts";
import { dbPassPrompt, select, shownOf } from "../../src/octocode/memory/db-pass/select.ts";
import type { SmallModel } from "../../src/octocode/memory/file/passes.ts";
import { rankNotes } from "../../src/octocode/memory/note-search.ts";
import { getMemory } from "../../src/octocode/memory/reads.ts";
import { MEMORY_KINDS } from "../../src/octocode/memory/record.ts";
import { memoryStore, type MemoryStore } from "../../src/octocode/memory/store.ts";
import { DAY_MS, emptyUsage } from "../../src/octocode/shared/util.ts";
import { fakeCtx } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

let cwd: string;
let store: MemoryStore;
const NOW = Date.UTC(2026, 11, 4);

beforeEach(() => {
	const root = tmp("memws-");
	cwd = path.join(root, "repo");
	fs.mkdirSync(cwd, { recursive: true });
	vi.stubEnv("OCTOCODE_HOME", path.join(root, "home"));
	vi.stubEnv("OCTOCODE_AGENT_DB", path.join(root, "agent.db"));
	store = memoryStore(cwd);
});
afterEach(() => {
	closeSharedAgentDb();
	vi.unstubAllEnvs();
});

const words = (keywords: string) => keywords.split(/\s+/).filter(Boolean);
/** Common words every seeded note shares, so they are not specific. */
const seed = () => {
	for (let i = 0; i < 6; i++)
		store.addMerged({ title: `Build step ${i}`, body: "build the packages with the script", author: "agent" }, NOW);
	store.addMerged({ title: "Other chores", body: "publish uses run verify upload", author: "agent" }, NOW);
};

describe("W1: keywords are filled with the most specific stems when the writer gave none", () => {
	it("set fills 3-6 keywords, rarest first, leaving out words every note shares", () => {
		seed();
		const { memory } = store.set(
			{
				title: "Publish uses the tarball",
				body: "Run the build script then verify the tarball checksum before the registry upload",
				author: "agent",
			},
			NOW,
		);
		const keys = words(memory.keywords);
		expect(keys.length).toBeGreaterThanOrEqual(3);
		expect(keys.length).toBeLessThanOrEqual(6);
		expect(keys).toEqual(expect.arrayContaining(["tarball", "checksum", "registry"]));
		expect(keys).not.toContain("build");
		expect(keys).not.toContain("script");
	});

	it("keeps keywords the writer gave, even from the user", () => {
		seed();
		const { memory } = store.set(
			{ title: "Tarball rule", body: "checksum registry upload tarball", keywords: "mine", author: "user" },
			NOW,
		);
		expect(memory.keywords).toBe("mine");
		const edited = store.set(
			{ id: memory.id, body: "checksum registry upload tarball again", author: "user" },
			NOW + 1,
		);
		expect(edited.memory.keywords).toBe("mine");
	});

	it("a user may clear keywords; a missing or empty value from an agent is filled", () => {
		seed();
		const body = "Run the tarball checksum before the registry upload";
		const kept = store.set({ title: "Tarball rule", body, keywords: "mine", author: "user" }, NOW).memory;
		const cleared = store.set({ id: kept.id, keywords: "", author: "user" }, NOW + 1).memory;
		expect(cleared.keywords).toBe("");
		const userNew = store.set(
			{ title: "Okapi rule", body: "forest stripes shy", keywords: "", author: "user" },
			NOW,
		).memory;
		expect(userNew.keywords).toBe("");
		const agentEmpty = store.set(
			{ title: "Giraffe rule", body: "leaves noon tall", keywords: "", author: "agent" },
			NOW,
		).memory;
		expect(words(agentEmpty.keywords).length).toBeGreaterThanOrEqual(3);
		const agentNone = store.set({ title: "Emu rule", body: "feathers run fast dust", author: "agent" }, NOW).memory;
		expect(words(agentNone.keywords).length).toBeGreaterThanOrEqual(3);
		const agentLong = store.set(
			{
				title: "Heron habits",
				body: "herons wade shallow marsh patiently hunting minnows frogs beetles dragonflies reeds sunrise estuary",
				author: "agent",
			},
			NOW,
		).memory;
		expect(words(agentLong.keywords).length).toBeGreaterThanOrEqual(3);
		expect(words(agentLong.keywords).length).toBeLessThanOrEqual(6);
	});

	it("fills the keywords of a merged note and of an edit that left them empty", () => {
		seed();
		const merged = store.addMerged(
			{ title: "Zebra crossing paint", body: "stripes thermoplastic colour", author: "reflection" },
			NOW,
		);
		expect(words(merged.keywords).length).toBeGreaterThanOrEqual(3);
		const plain = store.set({ title: "Plain", body: "short", keywords: "x", author: "agent" }, NOW).memory;
		expect(plain.keywords).toBe("x");
	});
});

describe("W2: consolidation splits a multi-topic note", () => {
	const long = (n: number) => `${"Giraffes eat leaves at noon. ".repeat(n)}Separately the registry needs a token.`;

	it("lists long agent-written notes, and not user-written or pinned ones", () => {
		const agent = store.addMerged({ title: "Giraffes and registry", body: long(30), author: "agent" }, NOW);
		store.set(
			{
				title: "User okapi",
				body: `Okapis hide in forests. ${"Stripes fade slowly. ".repeat(30)}`,
				keywords: "u",
				author: "user",
			},
			NOW,
		);
		const selection = select(store);
		expect(selection.long.map((m) => m.id)).toEqual([agent.id]);
		const prompt = dbPassPrompt(selection, NOW);
		expect(prompt).toContain(`M${agent.id}`);
		// One unknown kind rejects the whole reply, so the prompt names each kind the parser accepts.
		for (const kind of MEMORY_KINDS) expect(prompt).toContain(kind);
		expect(shownOf(selection).long.has(agent.id)).toBe(true);
	});

	it("split writes one note per part and archives the original", () => {
		const agent = store.addMerged({ title: "Giraffes and registry", body: long(30), author: "agent" }, NOW);
		const shown = { notes: new Set<number>(), candidates: new Set<number>(), long: new Set([agent.id]) };
		const ops = parseDbOps(
			JSON.stringify({
				ops: [
					{
						op: "split",
						id: agent.id,
						parts: [
							{ title: "Giraffe feeding", body: "Giraffes eat leaves at noon." },
							{ title: "Registry token", body: "The registry needs a token." },
						],
					},
				],
			}),
			shown,
		);
		const result = applyDbOps(store, ops, NOW);
		expect(result.applied[0]).toContain(`split M${agent.id}`);
		expect(
			store
				.list("all")
				.map((m) => m.title)
				.sort(),
		).toEqual(["Giraffe feeding", "Registry token"]);
		expect(store.get(agent.id)?.body).toContain("split into M");
	});

	it("refuses a split of a note that was not shown", () => {
		const shown = { notes: new Set<number>(), candidates: new Set<number>(), long: new Set<number>() };
		expect(() =>
			parseDbOps(
				JSON.stringify({
					ops: [
						{
							op: "split",
							id: 5,
							parts: [
								{ title: "One", body: "a" },
								{ title: "Two", body: "b" },
							],
						},
					],
				}),
				shown,
			),
		).toThrow(/M5/);
	});
});

describe("W3: use_count and last_used", () => {
	function scripted(): SmallModel {
		return {
			label: () => "faux/small",
			call: async () => ({
				text: JSON.stringify({ ops: [{ op: "noop" }] }),
				model: "faux/small",
				provider: "faux",
				modelId: "small",
				usage: emptyUsage(),
			}),
		};
	}
	const pass = () =>
		consolidateDatabase(
			fakeCtx({ cwd }),
			{
				api: { session: { appendEntry: vi.fn() }, usage: { record: vi.fn() } } as never,
				store,
				env: process.env,
				small: scripted(),
				timeoutMs: 5000,
				now: () => NOW,
			},
			"review",
		);

	it("consolidation archives agent-written notes unused for 60 days, never user-written, pinned or recently used ones", async () => {
		const old = NOW - 61 * DAY_MS;
		const stale = store.addMerged({ title: "Stale zebra note", body: "stripes", author: "agent" }, old);
		const reflected = store.addMerged({ title: "Stale giraffe note", body: "leaves", author: "reflection" }, old);
		const user = store.set({ title: "User okapi note", body: "forest", keywords: "k", author: "user" }, old).memory;
		const pinned = store.set(
			{ title: "Pinned lion note", body: "pride", keywords: "k", pinned: true, author: "agent" },
			old,
		).memory;
		const used = store.addMerged({ title: "Used tapir note", body: "snout", author: "agent" }, old);
		await store.markUsed([used.id], NOW - 5 * DAY_MS);
		const fresh = store.addMerged({ title: "Fresh emu note", body: "feathers", author: "agent" }, NOW - 5 * DAY_MS);
		const outcome = await pass();
		expect(outcome.text).toContain(`archived M${stale.id}`);
		expect(
			store
				.list("all")
				.map((m) => m.id)
				.sort((a, b) => a - b),
		).toEqual([user.id, pinned.id, used.id, fresh.id].sort((a, b) => a - b));
		expect(store.get(stale.id)?.body).toContain("unused for 60+ days");
		expect(store.get(reflected.id)?.keywords).toContain("memory-retired");
	});

	it("a get counts as a read; a recall alone does not", async () => {
		const note = store.addMerged({ title: "Read tapir note", body: "snout", author: "agent" }, NOW);
		await store.markUsed([note.id], NOW);
		expect(store.get(note.id)).toMatchObject({ useCount: 1, readCount: 0 });
		await getMemory(store, `M${note.id}`);
		expect(store.get(note.id)?.readCount).toBe(1);
	});

	it("ranks an agent note recalled several times but never read below an equal note, and spares user and pinned notes", async () => {
		const mk = (title: string, extra: string, author: string) =>
			store.set({ title, body: `zebra crossing paint ${extra}`, keywords: `zebra ${extra}`, author }, NOW).memory;
		const ignored = mk("Zebra crossing ignored", "alpha beta gamma delta", "agent");
		const read = mk("Zebra crossing read", "epsilon zeta theta iota", "agent");
		const user = mk("Zebra crossing user", "kappa lambda sigma omega", "user");
		for (let i = 0; i < 3; i++) await store.markUsed([ignored.id, read.id, user.id], NOW);
		await getMemory(store, `M${read.id}`);
		const score = (id: number) => store.search("zebra crossing paint", "all", 10).find((h) => h.id === id)!.score;
		expect(score(ignored.id)).toBeLessThan(score(read.id));
		expect(score(user.id)).toBeGreaterThanOrEqual(score(read.id) * 0.99);
	});

	it("the ranked memory search demotes such a note too", async () => {
		const mk = (title: string, extra: string) =>
			store.set({ title, body: `zebra crossing paint ${extra}`, keywords: `zebra ${extra}`, author: "agent" }, NOW)
				.memory;
		// The ignored note is newer, so an equal score would list it first (ties go to the higher id).
		const read = mk("Zebra crossing read", "epsilon zeta theta iota");
		const ignored = mk("Zebra crossing ignored", "alpha beta gamma delta");
		for (let i = 0; i < 3; i++) await store.markUsed([ignored.id, read.id], NOW);
		await getMemory(store, `M${read.id}`);
		const ids = (await rankNotes(store, { keywords: "zebra crossing paint", scope: "all" })).map(
			(hit) => hit.memory.id,
		);
		expect(ids).toEqual([read.id, ignored.id]);
	});

	it("records the notes it archived even when the model call fails", async () => {
		const stale = store.addMerged({ title: "Stale zebra note", body: "stripes", author: "agent" }, NOW - 61 * DAY_MS);
		store.addMerged(
			{
				title: "Giraffes and registry",
				body: `${"Giraffes eat leaves at noon. ".repeat(30)}Registry token.`,
				author: "agent",
			},
			NOW,
		);
		const appendEntry = vi.fn();
		const outcome = await consolidateDatabase(
			fakeCtx({ cwd }),
			{
				api: { session: { appendEntry }, usage: { record: vi.fn() } } as never,
				store,
				env: process.env,
				small: { label: () => "faux/small", call: async () => ({ error: "boom" }) },
				timeoutMs: 5000,
				now: () => NOW,
			},
			"review",
		);
		expect(outcome.error).toContain("boom");
		expect(outcome.text).toContain(`archived M${stale.id}`);
		expect(appendEntry).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ applied: [`archived M${stale.id} (unused)`] }),
		);
	});
});
