import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { selectInjection } from "../../src/octocode/memory/inject.ts";
import { recallNotice } from "../../src/octocode/memory/recall-notice.ts";
import { MemoryStore } from "../../src/octocode/memory/store.ts";
import { openAgentDb } from "../../src/storage/database.ts";
import { registeredWorkspace } from "../../src/storage/workspace-database.ts";
import { tmp } from "./helpers.ts";

// Recall is rare and precise: the prompt must carry specific words, and a note must match them specifically.

/** Distinct fillers so near-duplicate checks never merge the seeded notes. */
const FILLER = ["amber", "basalt", "cedar", "dune", "ember", "fjord", "garnet", "harbor", "indigo", "jasper"];
const SECOND = ["kelp", "lava", "moss", "nectar", "opal", "pearl", "quartz", "reef", "sage", "tundra"];
const THIRD = ["umber", "velvet", "willow", "xenon", "yarrow", "zinc", "anvil", "birch", "coral", "dahlia"];

function withStore<T>(run: (store: MemoryStore, workspace: string) => T): T {
	const workspace = tmp();
	const db = openAgentDb(path.join(tmp(), "memory.db"));
	try {
		const ws = registeredWorkspace(workspace, db);
		return run(new MemoryStore(db, "repo-a", ws.id, undefined, workspace), workspace);
	} finally {
		db.close();
	}
}

/** Eight notes whose titles all carry each of `words`: the words are common in this corpus. */
function seedCommon(store: MemoryStore, words: string[]): void {
	for (const [i, filler] of FILLER.slice(0, 8).entries())
		store.set({ title: `${words.join(" ")} ${filler} ${SECOND[i]} ${THIRD[i]}`, author: "agent" });
}

const recall = (store: MemoryStore, query: string, extra: { goal?: string; pinned?: boolean } = {}) =>
	selectInjection(store, { query, scope: "all", seen: new Set(), topK: 5, pinned: false, ...extra });

describe("recall gate", () => {
	it("keeps matching pins within the pinned budget even when they qualify by title", () => {
		withStore((store) => {
			for (const [i, title] of ["Parquet exporter", "Balance transaction", "Hearth fires"].entries())
				store.set({ title, body: (title + " ").repeat(48), author: "user", pinned: true }, 1000 + i);
			const pins = recall(store, "", { pinned: true });
			expect(pins?.ids).toHaveLength(1);
			const held = { id: 1, title: "Parquet exporter" };
			expect(pins?.ids).not.toContain(held.id);
			expect(recall(store, held.title, { pinned: true })?.ids).toEqual(pins?.ids);
		});
	});

	it("1. recalls nothing for a vague prompt whose words are common in the corpus", () => {
		withStore((store) => {
			seedCommon(store, ["build", "packages"]);
			expect(recall(store, "all done?\nbuild all packages")).toBeUndefined();
		});
	});

	it("2. still recalls the note a specific prompt names", () => {
		withStore((store) => {
			seedCommon(store, ["fix", "run", "check"]);
			const target = store.set({ title: "Run yarn oxfmt from the repo root", author: "agent" }).memory;
			const injection = recall(store, "fix the oxfmt run in yarn check");
			expect(injection?.ids[0]).toBe(target.id);
		});
	});

	it("3. searches the item goal only when the prompt has no content terms, and says so", () => {
		withStore((store) => {
			seedCommon(store, ["fix", "run", "check"]);
			const goalNote = store.set({ title: "Engine wave failures triage", author: "agent" }).memory;
			const goal = "Triage engine wave failures in provider config";
			const specific = recall(store, "fix the oxfmt run in yarn check", { goal });
			expect(specific?.ids ?? []).not.toContain(goalNote.id);
			const bare = recall(store, "continue", { goal });
			expect(bare?.ids).toEqual([goalNote.id]);
			expect(bare?.fromGoal).toBe(true);
			expect(specific?.fromGoal).not.toBe(true);
			expect(recallNotice([goalNote.id], undefined, 100, true)).toContain("for the active item's goal");
			expect(recallNotice([goalNote.id], undefined, 100)).not.toContain("goal");
		});
	});

	it("4. drops a note that matches one common title word and keeps one matching two specific terms", () => {
		withStore((store) => {
			seedCommon(store, ["session"]);
			for (const [i, filler] of FILLER.entries())
				store.set({ title: `${filler} ${SECOND[(i + 3) % 10]} ${THIRD[(i + 5) % 10]} unrelated`, author: "agent" });
			const common = store.set({ title: "Session cleanup", body: "unrelated", author: "agent" }).memory;
			const query = "session oxfmt lockfile";
			// Alone it is the best hit by far, yet it shares only a common word with the prompt.
			expect(recall(store, query)).toBeUndefined();
			const specific = store.set({
				title: "Regenerate generated files",
				body: "oxfmt lockfile",
				author: "agent",
			}).memory;
			expect(recall(store, query)?.ids).toEqual([specific.id]);
			expect(common.id).not.toBe(specific.id);
		});
	});

	it("5. recalls nothing for a rambling prompt that matches each note on a different single word", () => {
		withStore((store) => {
			const words = Array.from(
				{ length: 30 },
				(_, i) => `term${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}x`,
			);
			for (const [i, word] of words.slice(0, 10).entries())
				store.set({ title: `${word} ${FILLER[i]} ${SECOND[i]}`, author: "agent" });
			expect(recall(store, words.join(" "))).toBeUndefined();
		});
	});

	it("5b. drops a note that covers under a third of a long prompt's terms", () => {
		withStore((store) => {
			const words = Array.from(
				{ length: 30 },
				(_, i) => `term${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))}x`,
			);
			for (let i = 0; i < 10; i++)
				store.set({ title: `${words[2 * i]} ${words[2 * i + 1]} ${FILLER[i]} ${SECOND[i]}`, author: "agent" });
			expect(recall(store, words.join(" "))).toBeUndefined();
			const half = store.set({ title: words.slice(0, 12).join(" "), author: "agent" }).memory;
			expect(recall(store, words.join(" "))?.ids).toEqual([half.id]);
		});
	});

	it("6. keeps pinned notes and anchor matches on a vague prompt", () => {
		withStore((store, workspace) => {
			const file = path.join(workspace, "db/x.ts");
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, "a\nb\nc\n");
			seedCommon(store, ["build", "packages"]);
			const pinned = store.set({ title: "Always answer in French", pinned: true, author: "user" }).memory;
			const anchored = store.set(
				{ title: "Wrap balance updates in a transaction", author: "agent" },
				1_000,
				undefined,
				["db/x.ts:1-3"],
			).memory;
			store.finalizeSources(anchored);
			const injection = selectInjection(store, {
				query: "ok build db/x.ts",
				scope: "all",
				seen: new Set(),
				topK: 5,
				cwd: workspace,
			});
			expect(injection?.ids).toContain(pinned.id);
			expect(injection?.ids).toContain(anchored.id);
			expect(injection?.ids).toHaveLength(2);
		});
	});

	it("7. recalls the note a short specific prompt matches in its title on one word", () => {
		withStore((store) => {
			seedCommon(store, ["fix", "run"]);
			// A title word shared by a few notes is not rare enough to recall them alone.
			for (const [i, filler] of FILLER.slice(0, 3).entries())
				store.set({ title: `${THIRD[i]} fails ${filler} ${SECOND[i + 4]}`, author: "agent" });
			const target = store.set({
				title: "macOS sed needs an empty -i argument",
				body: "Use sed -i '' on macOS.",
				author: "agent",
			}).memory;
			expect(recall(store, "sed -i fails on my mac")?.ids).toEqual([target.id]);
		});
	});

	it("8. does not call anchor hits a goal recall", () => {
		withStore((store, workspace) => {
			const file = path.join(workspace, "db/x.ts");
			fs.mkdirSync(path.dirname(file), { recursive: true });
			fs.writeFileSync(file, "a\nb\nc\n");
			const anchored = store.set(
				{ title: "Wrap balance updates in a transaction", author: "agent" },
				1_000,
				undefined,
				["db/x.ts:1-3"],
			).memory;
			store.finalizeSources(anchored);
			store.set({ title: "Triage overdraft failures in the ledger", author: "agent" });
			const byStep = recall(store, "continue", { goal: "inspect db/x.ts" });
			expect(byStep?.ids).toEqual([anchored.id]);
			expect(byStep?.fromGoal).toBe(true);
			const injection = recall(store, "continue db/x.ts", { goal: "Triage overdraft failures in the ledger" });
			expect(injection?.ids).toEqual([anchored.id]);
			expect(injection?.fromGoal).not.toBe(true);
		});
	});
});
