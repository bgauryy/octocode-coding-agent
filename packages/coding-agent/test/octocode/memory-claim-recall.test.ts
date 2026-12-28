import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { memoryStore } from "../../src/octocode/memory/store.ts";
import {
	addItem,
	anchoredNote as anchoredNoteIn,
	claimChild,
	type ClaimWorkspace,
	claimSetup,
	claimWorkspace,
	dropClaimWorkspace,
	textOf,
} from "./memory-claim-helpers.ts";

let workspace: ClaimWorkspace;
let cwd: string;

beforeEach(() => {
	workspace = claimWorkspace("octo-claim-recall-");
	cwd = workspace.cwd;
});

afterEach(() => dropClaimWorkspace(workspace));

const setup = (options: Parameters<typeof claimSetup>[1] = {}) => claimSetup(cwd, options);
const anchoredNote = (title: string, source: string) => anchoredNoteIn(cwd, title, source);

describe("a prompt adds no saved note", () => {
	it.each(["ping", "how is the parser rewrite plan going?"])(
		"recalls nothing for %j, pinned notes included",
		async (prompt) => {
			memoryStore(cwd).set({ title: "Skills are core building blocks", scope: "global", pinned: true, author: "user" });
			memoryStore(cwd).set({ title: "Parser rewrite plan", body: "tokens first", author: "agent" });
			const { ctx, start } = setup();
			expect(await start(prompt)).toBeUndefined();
			expect(ctx.ui.notes).toEqual([]);
		},
	);

	it("recalls nothing for a prompt while an item is held", async () => {
		memoryStore(cwd).set({ title: "Parquet exporter quirks", author: "agent" });
		const { ctx, start } = setup();
		addItem(ctx, { title: "Exports", goal: "Fix the parquet exporter" });
		expect(await start("continue")).toBeUndefined();
	});

	it("recalls nothing when a file is read or edited", async () => {
		anchoredNote("Footer width rule", "src/footer.ts");
		const { result } = setup();
		expect(await result("edit", { queries: [{ path: "src/footer.ts", edits: [] }] })).toBeUndefined();
		expect(await result("bash", { command: "cat src/footer.ts" })).toBeUndefined();
	});
});

describe("claiming a backlog item", () => {
	it("adds the notes that match the item's goal to the claim's reply, once, and tells the user which item", async () => {
		const note = memoryStore(cwd).set({
			title: "Parquet exporter quirks",
			body: "flush before close",
			author: "agent",
		});
		memoryStore(cwd).set({ title: "Theme colors", body: "use tokens", author: "agent" });
		const { ctx, branch, claim } = setup();
		const ref = addItem(ctx, { title: "Exports", goal: "Fix the parquet exporter" });
		const first = await claim(ref);
		expect(textOf(first)).toContain("Parquet exporter quirks");
		expect(textOf(first)).not.toContain("Theme colors");
		expect(ctx.ui.notes).toEqual([
			{
				message: `Recalled for ${ref}: M${note.memory.id} (${note.memory.scope}) · Parquet exporter quirks`,
				type: "info",
			},
		]);
		branch.push({
			type: "message",
			id: "r1",
			message: { role: "toolResult", toolName: "backlog", content: first.content, details: first.details },
		});
		expect(await claim(ref)).toBeUndefined();
	});

	it("finds notes by the item's title, its paths and its tags", async () => {
		const { ctx, claim } = setup();
		memoryStore(cwd).set({ title: "Zeppelin docking order", author: "agent" });
		anchoredNote("Match both chip labels", "src/footer.ts");
		memoryStore(cwd).set({ title: "Quokka release train", author: "agent" });
		const ref = addItem(ctx, {
			title: "Zeppelin docking",
			goal: "All checks are green on the merged tree and the report is saved",
			paths: ["src/footer.ts"],
			tags: ["quokka", "release"],
		});
		const text = textOf(await claim(ref));
		for (const title of ["Zeppelin docking order", "Match both chip labels", "Quokka release train"])
			expect(text).toContain(title);
	});

	it("adds nothing when no note matches, not even a pinned one", async () => {
		memoryStore(cwd).set({ title: "Reply in short sentences", pinned: true, author: "user" });
		const { ctx, claim } = setup();
		expect(await claim(addItem(ctx, { title: "Exports", goal: "Fix the parquet exporter" }))).toBeUndefined();
		expect(ctx.ui.notes).toEqual([]);
	});

	it("adds nothing for a note that shares one word with the item", async () => {
		memoryStore(cwd).set({ title: "Event-loop rewrite: user decisions", author: "agent" });
		const { ctx, claim } = setup();
		for (const [title, goal] of [
			["Hook event names", "Every hook reports the event it ran for"],
			["Rewrite the narrow footer layout", "The footer shows context use"],
		] as const)
			expect(await claim(addItem(ctx, { title, goal })), title).toBeUndefined();
	});

	it("does not take a global note's file for a file of the same name here", async () => {
		fs.mkdirSync(path.join(cwd, "docs"));
		fs.writeFileSync(path.join(cwd, "docs", "FEATURES.md"), "# Features\n");
		const store = memoryStore(cwd);
		const { memory } = store.set(
			{ title: "Skills are core building blocks", scope: "global", author: "agent" },
			Date.now(),
			undefined,
			["docs/FEATURES.md"],
		);
		store.finalizeSources(memory);
		const { ctx, claim } = setup();
		for (const place of ["docs/FEATURES.md", "docs/"])
			expect(
				await claim(addItem(ctx, { title: "Tidy", goal: "Shorter pages", paths: [place] })),
				place,
			).toBeUndefined();
	});

	it("adds nothing for the entry of a batch that another session holds", async () => {
		memoryStore(cwd).set({ title: "Parquet exporter quirks", author: "agent" });
		memoryStore(cwd).set({ title: "Zeppelin docking order", author: "agent" });
		const { ctx, result } = setup();
		const mine = addItem(ctx, { title: "Exports", goal: "Fix the parquet exporter" });
		const held = { sessionManager: { getSessionId: () => "another-session" }, cwd } as typeof ctx;
		const theirs = addItem(held, { title: "Zeppelin docking", goal: "Dock the zeppelin" });
		const text = textOf(await result("backlog", { op: "claim", items: [{ id: mine }, { id: theirs }] }));
		expect(text).toContain("Parquet exporter quirks");
		expect(text).not.toContain("Zeppelin docking order");
		expect(await result("backlog", { op: "claim", items: [{ id: theirs }] })).toBeUndefined();
	});

	it("adds nothing to a failed claim, to another operation, or while recall is off", async () => {
		memoryStore(cwd).set({ title: "Parquet exporter quirks", author: "agent" });
		const on = setup();
		const ref = addItem(on.ctx, { title: "Exports", goal: "Fix the parquet exporter" });
		expect(await on.claim(ref, { isError: true })).toBeUndefined();
		expect(await on.result("backlog", { op: "get", id: ref })).toBeUndefined();
		expect(await setup({ recall: "off" }).claim(ref)).toBeUndefined();
		vi.stubEnv("OCTOCODE_MEMORY_AUTO", "0");
		expect(await setup().claim(ref)).toBeUndefined();
	});
});

describe("a child that starts with an item", () => {
	const child = (ctx: ReturnType<typeof setup>["ctx"], ref: string, recall?: "main" | "all") =>
		claimChild(cwd, ctx, ref, recall);

	it("gets the item's notes once when memory.recall is all, and none otherwise", async () => {
		const note = memoryStore(cwd).set({ title: "Parquet exporter quirks", author: "agent" }).memory;
		const { ctx } = setup();
		const ref = addItem(ctx, { title: "Exports", goal: "Fix the parquet exporter" });
		const all = child(ctx, ref, "all");
		const started = await all.start("You are a subagent. Shared context.");
		expect(started.message.details.ids).toEqual([note.id]);
		all.branch.push({ type: "custom_message", id: "m1", ...started.message });
		expect(await all.start("One more thing")).toBeUndefined();
		expect(await child(ctx, ref).start("You are a subagent.")).toBeUndefined();
		expect(await setup({ isSubagent: true, recall: "all" }).start("parquet exporter quirks")).toBeUndefined();
	});
});
