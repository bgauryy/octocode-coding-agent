import { createEventBus } from "@octocodeai/octocode-agent-core";
import { visibleWidth } from "@octocodeai/octocode-tui";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentSession } from "../../src/core/agent-session.ts";
import { getApplicationPort } from "../../src/core/application/index.ts";
import { registerWebNotices } from "../../src/octocode/ui/web-notices.ts";
import { recallNotice } from "../../src/octocode/memory/recall-notice.ts";
import { memoryStore } from "../../src/octocode/memory/store.ts";
import { sharedAgentDb } from "../../src/storage/database.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import {
	addItem,
	anchoredNote,
	claimChild,
	type ClaimWorkspace,
	claimSetup,
	claimWorkspace,
	dropClaimWorkspace,
} from "./memory-claim-helpers.ts";

// The notice that names the recalled memories once their injection is committed.

let workspace: ClaimWorkspace;
let cwd: string;
let columns: PropertyDescriptor | undefined;

beforeEach(() => {
	workspace = claimWorkspace("octo-memory-notice-");
	cwd = workspace.cwd;
	columns = Object.getOwnPropertyDescriptor(process.stdout, "columns");
	Object.defineProperty(process.stdout, "columns", { value: 80, configurable: true, writable: true });
});

afterEach(() => {
	if (columns) Object.defineProperty(process.stdout, "columns", columns);
	else delete (process.stdout as { columns?: number }).columns;
	dropClaimWorkspace(workspace);
});

const WORDS = [
	"alpha omega checkpoints retained forever across sessions",
	"bravo tango branches dropped silently without warning",
	"cobalt sierra snapshots stored beside transcripts",
	"delta victor undo history capped per workspace",
	"ember yankee restores files before messages",
	"fjord whiskey prunes stale checkpoints weekly",
	"garnet xray syncs rewinds between panes",
	"harbor quebec locks rewinds during streaming",
	"indigo papa logs every rewind target",
	"jasper romeo refuses rewinds mid tool call",
];

/** Claims an item whose goal is `goal` (and which names `src/footer.ts`) and returns the notice the user saw. */
async function claimed(goal = "rewind checkpoints", options: { paths?: string[] } = {}) {
	const h = claimSetup(cwd);
	const ref = addItem(h.ctx, { title: "Rewind checkpoints", goal, ...(options.paths ? { paths: options.paths } : {}) });
	await h.claim(ref);
	return { notes: h.ctx.ui.notes as Array<{ message: string; type: string }>, ref, h };
}

describe("recall notice", () => {
	it("shows the item and one memory's id and title", async () => {
		memoryStore(cwd).set({ title: "Rewind keeps checkpoints", author: "agent" });
		const { notes, ref } = await claimed();
		expect(notes).toEqual([
			{ message: `Recalled for ${ref}: M1 (workspace) · Rewind keeps checkpoints`, type: "info" },
		]);
	});

	it("shows a count and every title for several memories", async () => {
		const store = memoryStore(cwd);
		store.set({ title: "Rewind keeps checkpoints", author: "agent" });
		store.set({ title: "Rewind drops branches", author: "agent" });
		process.stdout.columns = 120;
		const {
			notes: [note],
			ref,
		} = await claimed();
		expect(note?.message).toMatch(new RegExp(`^Recalled 2 memories for ${ref}: `));
		expect(note?.message).toContain("M1 (workspace) · Rewind keeps checkpoints");
		expect(note?.message).toContain("M2 (workspace) · Rewind drops branches");
	});

	it("truncates a long title to the terminal width", async () => {
		memoryStore(cwd).set({ title: `Rewind ${"very long ".repeat(30)}title`, author: "agent" });
		const {
			notes: [note],
			ref,
		} = await claimed();
		expect(note?.message.length).toBeLessThanOrEqual(80);
		expect(note?.message).toMatch(new RegExp(`^Recalled for ${ref}: M1 \\(workspace\\) · Rewind very long .*…$`));
	});

	it("never shows a secret from a title", async () => {
		// The store refuses a secret, so a note written by hand before that check is inserted directly.
		const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
		const store = memoryStore(cwd);
		sharedAgentDb()
			.db.prepare(
				"INSERT INTO memories(scope, repo_key, kind, title, body, keywords, pinned, author, created_at, updated_at) VALUES ('project', ?, 'fact', ?, '', 'rewind checkpoints', 0, 'agent', 1, 1)",
			)
			.run(store.repoKey, `Rewind checkpoints token ${secret}`);
		const {
			notes: [note],
		} = await claimed();
		expect(note?.message).toContain("Recalled for");
		expect(note?.message).not.toContain(secret);
		expect(note?.message).toContain("[redacted]");
	});

	it.each([4, 5])("never exceeds the width with %i memories", async (count) => {
		// Three notes for the file the item names, the rest by its words.
		for (const title of WORDS.slice(1, 4)) anchoredNote(cwd, title, "src/footer.ts");
		const extra = ["amber", "basalt", "cedar", "dune"];
		for (const name of extra.slice(0, count - 3))
			memoryStore(cwd).set({ title: `Rewind checkpoints ${name} ${name}x`, author: "agent" });
		const {
			notes: [note],
			ref,
		} = await claimed("rewind checkpoints", { paths: ["src/footer.ts"] });
		expect(note?.message.length).toBeLessThanOrEqual(80);
		expect(note?.message).toMatch(new RegExp(`^Recalled ${count} memories for ${ref}: M\\d+, `));
		expect(note?.message).toMatch(/\(\/memory last shows them\)$/);
	});

	it("names the scope of a global memory", async () => {
		memoryStore(cwd).set({ title: "Rewind keeps checkpoints", scope: "global", author: "agent" });
		const { notes, ref } = await claimed();
		expect(notes[0]?.message).toBe(`Recalled for ${ref}: M1 (global) · Rewind keeps checkpoints`);
	});

	it("measures the width in terminal columns for wide characters", async () => {
		memoryStore(cwd).set({ title: `Rewind ${"日本語のとても長い題名".repeat(8)}`, author: "agent" });
		const {
			notes: [single],
			ref,
		} = await claimed();
		expect(visibleWidth(single.message)).toBeLessThanOrEqual(80);
		expect(single?.message).toMatch(new RegExp(`^Recalled for ${ref}: M1 \\(workspace\\) · Rewind 日本語.*…$`));
	});

	it("keeps several wide-character titles within the width", async () => {
		const store = memoryStore(cwd);
		store.set({ title: `Rewind 🔥🔥🔥 ${"漢字".repeat(30)}`, author: "agent" });
		store.set({ title: `Rewind ${"ひらがな".repeat(30)} 🚀`, author: "agent" });
		process.stdout.columns = 90;
		const {
			notes: [note],
		} = await claimed();
		expect(visibleWidth(note.message)).toBeLessThanOrEqual(90);
	});

	it("reaches the web view's notice activity through the notice route", async () => {
		memoryStore(cwd).set({ title: "Rewind keeps checkpoints", author: "agent" });
		const session = {
			sessionId: "session-test",
			messages: [],
			isStreaming: false,
			subscribe: () => () => undefined,
		} as unknown as AgentSession;
		const service = getApplicationPort(session);
		try {
			const web = fakeHost();
			Object.assign(web.api, { channels: createEventBus() });
			registerWebNotices(web.api);
			const {
				notes: [note],
				ref,
			} = await claimed();
			await web.emit("ui_notice", { message: note.message, level: note.type }, fakeCtx({ cwd }));
			const texts = (service.getSnapshot().activities ?? [])
				.filter((activity) => activity.kind === "notice")
				.map((activity) => JSON.stringify(activity));
			expect(
				texts.some((text) => text.includes(`Recalled for ${ref}: M1 (workspace) · Rewind keeps checkpoints`)),
			).toBe(true);
		} finally {
			await service.dispose();
		}
	});

	it("shows nothing at a prompt, nor in a subagent that receives the notes", async () => {
		memoryStore(cwd).set({ title: "Rewind keeps checkpoints", author: "agent" });
		const parent = claimSetup(cwd);
		const ref = addItem(parent.ctx, { title: "Rewind", goal: "rewind checkpoints" });
		expect(await parent.start("rewind checkpoints")).toBeUndefined();
		expect(parent.ctx.ui.notes).toEqual([]);
		const child = claimChild(cwd, parent.ctx, ref, "all");
		expect((await child.start("You are a subagent.")).message.details.ids).toEqual([1]);
		expect(child.ctx.ui.notes).toEqual([]);
	});
});

describe("recall notice collapse", () => {
	const many = (n: number) =>
		Array.from({ length: n }, (_, i) => ({ id: i + 1, scope: "workspace", title: `Title number ${i + 1} is long` }));

	it("collapses to ids with '+K more' and the /memory pointer when titles do not fit 80 columns", () => {
		const recalled = many(40);
		const text = recallNotice(
			"B7",
			recalled.map((m) => m.id),
			recalled,
			80,
		);
		expect(text).not.toContain("Title number");
		expect(text).toMatch(/^Recalled 40 memories for B7: M1, /);
		expect(text).toMatch(/\+\d+ more \(\/memory last shows them\)$/);
		expect(visibleWidth(text)).toBeLessThanOrEqual(80);
	});

	it("keeps every title when they fit", () => {
		const recalled = many(2);
		const text = recallNotice(
			"B7",
			recalled.map((m) => m.id),
			recalled,
			120,
		);
		expect(text).toContain("Title number 1 is long");
		expect(text).toContain("Title number 2 is long");
	});
});
