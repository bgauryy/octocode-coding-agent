import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeSharedAgentDb } from "../../../db/src/api.ts";
import { parseTemplate } from "../../src/octocode/memory/command.ts";
import { MEMORY_HEADER, selectInjection, TOTAL_BUDGET } from "../../src/octocode/memory/inject.ts";
import { registerMemory } from "../../src/octocode/memory/register.ts";
import { memoryStore } from "../../src/octocode/memory/store.ts";
import { Subcommands } from "../../src/octocode/shared/commands.ts";
import { DAY_MS } from "../../src/octocode/shared/util.ts";
import { fakeCtx, fakeHost, fakePermission } from "./fake-host.ts";
import { addItem, claimChild, claimSetup } from "./memory-claim-helpers.ts";

// Memory recall and hygiene: tool guidance, age labels, notices, keyword dedup, related memories, the body
// warning, subagent recall by goal, `/memory review` and the `reference` kind, each through the tool, hooks or command.

let root: string;
let cwd: string;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "octo-memory-recall-"));
	cwd = path.join(root, "repo");
	fs.mkdirSync(cwd);
	vi.stubEnv("OCTOCODE_HOME", path.join(root, "home"));
	vi.stubEnv("OCTOCODE_AGENT_DB", "");
	vi.stubEnv("OCTOCODE_MEMORY_AUTO", "");
});

afterEach(() => {
	closeSharedAgentDb();
	vi.unstubAllEnvs();
	fs.rmSync(root, { recursive: true, force: true });
});

function setup(
	options: {
		isSubagent?: boolean;
		recall?: "off" | "main" | "all";
	} = {},
) {
	const fake = fakeHost(options.recall ? { memory: { recall: options.recall } } : {});
	const commands = new Subcommands();
	registerMemory(fake.api, {
		commands,
		isSubagent: options.isSubagent ?? false,
		permission: fakePermission(),
	});
	return { ...fake, tool: fake.tools.get("memory"), command: commands.get("memory") };
}

function ctxFor(options: { trusted?: boolean; hasUI?: boolean; branch?: unknown[] } = {}) {
	const ctx = fakeCtx({ cwd, hasUI: options.hasUI ?? true, mode: "rpc" });
	Object.assign(ctx, { isProjectTrusted: () => options.trusted ?? true });
	Object.assign(ctx.sessionManager, { getBranch: () => options.branch ?? [] });
	return ctx;
}

const run = async (tool: any, params: Record<string, unknown>, ctx = ctxFor()) =>
	(
		await tool.execute(
			"call",
			{ goal: "Remember a preference", reason: "user requested", ...params },
			undefined,
			undefined,
			ctx,
		)
	).content[0].text as string;

describe("memory tool guidance", () => {
	it("declares identical description and snippet bytes for every role", () => {
		const main = setup().tool;
		const child = setup({ isSubagent: true }).tool;
		expect(child.description).toBe(main.description);
		expect(child.promptSnippet).toBe(main.promptSnippet);
	});
});

describe("memory age labels", () => {
	it("shows each memory's age on tool lines and injected lines", async () => {
		const { tool } = setup();
		const store = memoryStore(cwd);
		store.set(
			{ title: "Rewind keeps checkpoints", body: "per session", kind: "decision", author: "agent" },
			Date.now() - 12 * DAY_MS - 1000,
		);
		expect(await run(tool, { op: "search", query: "checkpoints" })).toMatch(
			/^M1 \(workspace, decision, 12d\) Rewind keeps checkpoints/m,
		);
		const injection = selectInjection(store, { query: "rewind checkpoints", scope: "all", seen: new Set(), topK: 4 });
		expect(injection?.content.split("\n").find((line) => line.startsWith("M1 "))).toMatch(
			/^M1 \(workspace, decision, 12d\) \(agent-written\) "Rewind/,
		);
	});
});

describe("saving memories", () => {
	it("counts keywords in the duplicate check", async () => {
		const { tool } = setup();
		const keywords = "mcp octocode output contract structuresearch stale server restart";
		await run(tool, { op: "set", title: "Octocode server bugs", body: "restart fixes it", keywords });
		// Title and body share 2 of 7 words; with the shared keywords the overlap is 8 of 11.
		await expect(run(tool, { op: "set", title: "Stale server errors", body: "restart it", keywords })).rejects.toThrow(
			/Similar memory M1/,
		);
		expect(await run(tool, { op: "set", title: "Stale server errors", body: "restart it" })).toMatch(/^Saved M2/);
	});

	it("lists up to two related memories after a save, never the saved one", async () => {
		const { tool } = setup();
		await run(tool, { op: "set", title: "Yarn builds", body: "run yarn build at the root" });
		await run(tool, { op: "set", title: "Lint with oxlint", body: "yarn lint runs it" });
		await run(tool, { op: "set", title: "Format with oxfmt", body: "yarn format" });
		const saved = await run(tool, { op: "set", title: "Yarn tests", body: "yarn test in each package" });
		const related = saved.split("\n").find((line) => line.startsWith("Related: "));
		expect(related?.split("; ")).toHaveLength(2);
		expect(related).toMatch(/^Related: M1 Yarn builds; /);
		expect(related).not.toContain("M4");
		expect(await run(tool, { op: "set", title: "Unrelated zebra note" })).not.toContain("Related:");
	});

	it("keeps a long body but warns to shorten it", async () => {
		const { tool } = setup();
		const body = `${"word ".repeat(120)}end`;
		const saved = await run(tool, { op: "set", title: "Long note", body });
		expect(saved).toMatch(/^Saved M1/);
		expect(saved).toContain(`Kept, but the body is ${body.length} chars: shorten it to under 500`);
		expect(memoryStore(cwd).get(1)?.body).toBe(body);
		expect(await run(tool, { op: "set", title: "Short note", body: "brief" })).not.toContain("Kept, but");
	});
});

describe("what recall searches by", () => {
	it("keeps the whole injected message, header included, within the total budget", () => {
		const store = memoryStore(cwd);
		// Few enough that the query words stay uncommon in the store.
		const names = ["alpha", "bravo", "charlie", "delta", "echo"];
		for (const name of names)
			store.set({ title: `Parser ${name} rewrite`, body: `parser rewrite ${name} `.repeat(30), author: "user" });
		const injection = selectInjection(store, { query: "parser rewrite note", scope: "all", seen: new Set(), topK: 10 });
		expect(injection?.ids.length).toBeGreaterThan(0);
		expect(injection!.ids.length).toBeLessThan(names.length);
		expect(injection!.content.startsWith(MEMORY_HEADER)).toBe(true);
		expect(injection!.content.length).toBeLessThanOrEqual(TOTAL_BUDGET);
	});
});

describe("subagent recall", () => {
	it("gives a lean child no memory notes: its automatic-memory switch is off", async () => {
		memoryStore(cwd).set({ title: "Parquet exporter quirks", author: "agent" });
		const parent = claimSetup(cwd);
		const ref = addItem(parent.ctx, { title: "Exports", goal: "Fix the parquet exporter" });
		expect((await claimChild(cwd, parent.ctx, ref, "all").start("You are a subagent.")).message.details.ids).toEqual([
			1,
		]);
		// A lean child's process is started with `OCTOCODE_MEMORY_AUTO=0` (asserted in subagent-tiers.test.ts).
		vi.stubEnv("OCTOCODE_MEMORY_AUTO", "0");
		expect(await claimChild(cwd, parent.ctx, ref, "all").start("You are a subagent.")).toBeUndefined();
	});
});

describe("/memory review", () => {
	it("lists memories never used or not updated in N days, with why and how to act", async () => {
		const command = setup().command!;
		const store = memoryStore(cwd);
		const now = Date.now();
		const old = store.set({ title: "Old used note", author: "agent" }, now - 40 * DAY_MS).memory;
		const unused = store.set({ title: "Fresh unused note", author: "agent" }, now - DAY_MS).memory;
		const fresh = store.set({ title: "Recent popular entry", author: "agent" }, now - DAY_MS).memory;
		await store.markUsed([old.id, fresh.id]);
		const ctx = ctxFor({ hasUI: false });
		await command.handler("review", ctx);
		expect(ctx.ui.notes.at(-1)!.message).toBe(
			[
				"Memories never used or not updated in 30 days:",
				`  M${old.id} (workspace, fact) Old used note (updated 40d ago)`,
				`  M${unused.id} (workspace, fact) Fresh unused note (never used, updated 1d ago)`,
				"Edit or delete one in the TUI: /memory, then pick it.",
			].join("\n"),
		);
		await command.handler("review 50", ctx);
		expect(ctx.ui.notes.at(-1)!.message).not.toContain("Old used note");
		await command.handler("review 0", ctx);
		expect(ctx.ui.notes.at(-1)).toEqual({ message: "Usage: /memory review [days|dismiss]", type: "warning" });
	});

	it("--dry-run lists what consolidation would archive and changes nothing", async () => {
		const command = setup().command!;
		const store = memoryStore(cwd);
		const now = Date.now();
		const stale = store.set({ title: "Zebra paint", author: "agent" }, now - 70 * DAY_MS).memory;
		const mine = store.set({ title: "My own old note", author: "user" }, now - 70 * DAY_MS).memory;
		const ctx = ctxFor({ hasUI: false });
		await command.handler("review --dry-run", ctx);
		const message = ctx.ui.notes.at(-1)!.message;
		expect(message).toContain("Dry run");
		expect(message).toContain(`M${stale.id}`);
		// A user's note is never archived on its own; it is only listed for review.
		expect(message.split("Never injected")[0]).not.toContain(`M${mine.id}`);
		expect(store.list("all", 10).map((memory) => memory.id)).toEqual(expect.arrayContaining([stale.id, mine.id]));
		expect(store.get(stale.id)!.keywords).not.toContain("memory-retired");
		await command.handler("review --dry-run", ctx);
		expect(ctx.ui.notes.at(-1)!.message).toBe(message);
	});

	it("--dry-run also lists unpinned workspace notes never injected after 14 days, never pinned or global ones", async () => {
		const command = setup().command!;
		const store = memoryStore(cwd);
		const now = Date.now();
		const old = (title: string, extra: Record<string, unknown> = {}) =>
			store.set({ title, author: "user", ...extra }, now - 20 * DAY_MS).memory;
		const never = old("Zebra paint colours");
		const pinned = old("Deploy window tuesdays", { pinned: true });
		const global = old("Prefer yarn workspaces", { scope: "global" });
		const used = old("Giraffe feeding times");
		const young = store.set({ title: "Octopus tank temperature", author: "user" }, now - 3 * DAY_MS).memory;
		await store.markUsed([used.id]);
		const ctx = ctxFor({ hasUI: false });
		await command.handler("review --dry-run", ctx);
		const message = ctx.ui.notes.at(-1)!.message;
		expect(message).toContain("Never injected after 14 days");
		expect(message).toContain(`M${never.id}`);
		for (const other of [pinned, global, used, young]) expect(message).not.toContain(`M${other.id}`);
		expect(store.get(never.id)!.keywords).not.toContain("memory-retired");
	});

	it("opens the due memories in the picker, whose actions edit or delete them", async () => {
		const command = setup().command!;
		memoryStore(cwd).set({ title: "Unused note", author: "agent" });
		const ctx = ctxFor();
		const titles: string[] = [];
		// Pick the memory, choose Delete, confirm it, then dismiss the list it returns to.
		Object.assign(ctx.ui, {
			select: async (title: string, options: string[]) => {
				titles.push(title);
				if (titles.length === 1) return options.find((option) => option.includes("Unused note"));
				return titles.length <= 3 ? "Delete" : undefined;
			},
		});
		await command.handler("review", ctx);
		expect(titles[0]).toBe("Memories never used or not updated in 30 days (pick one to edit or delete)");
		expect(titles[1]).toBe("M1 Unused note");
		expect(memoryStore(cwd).get(1)).toBeUndefined();
	});
});

describe("reference kind", () => {
	it("saves, reads and edits a reference memory beside the existing kinds", async () => {
		const { tool } = setup();
		expect(tool.parameters.properties.kind.enum).toEqual([
			"preference",
			"fact",
			"decision",
			"gotcha",
			"procedure",
			"reference",
		]);
		expect(
			await run(tool, {
				op: "set",
				title: "Release dashboard",
				body: "https://example.com/releases",
				kind: "reference",
			}),
		).toMatch(/^Saved M1 \(workspace, reference, 0d\) Release dashboard/);
		expect(memoryStore(cwd).get(1)?.kind).toBe("reference");
		expect(await run(tool, { op: "set", id: "M1", kind: "decision" })).toMatch(
			/^Updated M1 \(workspace, decision, 0d\)/,
		);
		expect(await run(tool, { op: "set", id: "M1", kind: "reference" })).toMatch(
			/^Updated M1 \(workspace, reference, 0d\)/,
		);
		expect(parseTemplate("kind: reference\n---\n").kind).toBe("reference");
	});

	it("ranks a memory nobody used for long below an equal one in use, and keeps a pinned one up", async () => {
		const store = memoryStore(cwd);
		const old = Date.now() - 100 * DAY_MS;
		const add = (title: string, body: string, pinned = false) =>
			store.set({ title, body: `parser ${body}`, keywords: "misc", author: "agent", pinned }, old).memory;
		const unused = add("first entry", "tokens split on commas before lookup");
		const used = add("second thing", "errors recover at statement ends always");
		const pinned = add("third item", "grammar tables generated during builds nightly", true);
		await store.markUsed([used.id]);
		const ids = store.search("parser").map((hit) => hit.id);
		expect(ids).toHaveLength(3);
		expect(ids.indexOf(used.id)).toBeLessThan(ids.indexOf(unused.id));
		expect(ids.indexOf(pinned.id)).toBeLessThan(ids.indexOf(unused.id));
	});
});
