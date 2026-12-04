import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createEventBus } from "@octocodeai/octocode-agent-core";
import { visibleWidth } from "@octocodeai/octocode-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeSharedAgentDb } from "../../../db/src/api.ts";
import type { AgentSession } from "../../src/core/agent-session.ts";
import { getApplicationPort } from "../../src/core/application/index.ts";
import { registerWebNotices } from "../../src/octocode/ui/web-notices.ts";
import { recallNotice } from "../../src/octocode/memory/recall-notice.ts";
import { registerMemory } from "../../src/octocode/memory/register.ts";
import { memoryStore } from "../../src/octocode/memory/store.ts";
import { Subcommands } from "../../src/octocode/shared/commands.ts";
import { fakeCtx, fakeHost, fakePermission } from "./fake-host.ts";

// The notice that names the recalled memories once their injection is committed.

let root: string;
let cwd: string;
let columns: PropertyDescriptor | undefined;

beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "octo-memory-notice-"));
	cwd = path.join(root, "repo");
	fs.mkdirSync(cwd);
	vi.stubEnv("OCTOCODE_HOME", path.join(root, "home"));
	vi.stubEnv("OCTOCODE_AGENT_DB", "");
	vi.stubEnv("OCTOCODE_MEMORY_AUTO", "");
	columns = Object.getOwnPropertyDescriptor(process.stdout, "columns");
	Object.defineProperty(process.stdout, "columns", { value: 80, configurable: true, writable: true });
});

afterEach(() => {
	closeSharedAgentDb();
	vi.unstubAllEnvs();
	if (columns) Object.defineProperty(process.stdout, "columns", columns);
	else delete (process.stdout as { columns?: number }).columns;
	fs.rmSync(root, { recursive: true, force: true });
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

async function recall(prompt: string, isSubagent = false, details?: Record<string, unknown>) {
	const fake = fakeHost();
	registerMemory(fake.api, {
		commands: new Subcommands(),
		isSubagent,
		permission: fakePermission(),
		...(isSubagent ? { goal: prompt } : {}),
	});
	const ctx = fakeCtx({ cwd, hasUI: true, mode: "rpc" });
	Object.assign(ctx, { isProjectTrusted: () => true });
	Object.assign(ctx.sessionManager, { getBranch: () => [] });
	const result = (await fake.fire(
		"before_agent_start",
		{ systemPromptOptions: { sections: {}, contextFiles: [] }, prompt },
		ctx,
	)) as any;
	const message = result?.message ?? details;
	if (message) await fake.fire("message_end", { message: { role: "custom", ...message } }, ctx);
	return ctx.ui.notes;
}

describe("recall notice", () => {
	it("shows one memory's id and title", async () => {
		memoryStore(cwd).set({ title: "Rewind keeps checkpoints", author: "agent" });
		expect(await recall("rewind checkpoints")).toEqual([
			{ message: "Recalled M1 (workspace) · Rewind keeps checkpoints", type: "info" },
		]);
	});

	it("shows a count and every title for several memories", async () => {
		const store = memoryStore(cwd);
		store.set({ title: "Rewind keeps checkpoints", author: "agent" });
		store.set({ title: "Rewind drops branches", author: "agent" });
		process.stdout.columns = 120;
		const [note] = await recall("rewind checkpoints");
		expect(note?.message).toMatch(/^Recalled 2 memories: /);
		expect(note?.message).toContain("M1 (workspace) · Rewind keeps checkpoints");
		expect(note?.message).toContain("M2 (workspace) · Rewind drops branches");
	});

	it("truncates a long title to the terminal width", async () => {
		memoryStore(cwd).set({ title: `Rewind ${"very long ".repeat(30)}title`, author: "agent" });
		const [note] = await recall("rewind checkpoints");
		expect(note?.message.length).toBeLessThanOrEqual(80);
		expect(note?.message).toMatch(/^Recalled M1 \(workspace\) · Rewind very long .*…$/);
	});

	it("never shows a secret from a body or a title", async () => {
		// The store refuses a secret, so a note written by hand before the check is simulated by the injection's details.
		const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
		const [note] = await recall("rewind checkpoints", false, {
			customType: "octocode-memory",
			content: "x",
			display: false,
			details: { ids: [1], updated: [1], titles: [`Rewind token ${secret}`], scopes: ["global"] },
		});
		expect(note?.message).not.toContain(secret);
		expect(note?.message).toContain("[redacted]");
	});

	it.each([5, 10])("never exceeds the width with %i memories", async (count) => {
		const store = memoryStore(cwd);
		for (let i = 0; i < count; i++) store.set({ title: WORDS[i], pinned: true, author: "agent" });
		const [note] = await recall("rewind checkpoints");
		expect(note?.message.length).toBeLessThanOrEqual(80);
		expect(note?.message).toMatch(new RegExp(`^Recalled ${count} memories: M\\d+, `));
		expect(note?.message).toMatch(/\(\/memory last shows them\)$/);
	});

	it("names the scope of a global memory", async () => {
		memoryStore(cwd).set({ title: "Rewind keeps checkpoints", scope: "global", author: "agent" });
		expect((await recall("rewind checkpoints"))[0]?.message).toBe("Recalled M1 (global) · Rewind keeps checkpoints");
	});

	it("measures the width in terminal columns for wide characters", async () => {
		const store = memoryStore(cwd);
		store.set({ title: `Rewind ${"日本語のとても長い題名".repeat(8)}`, author: "agent" });
		const [single] = await recall("rewind checkpoints");
		expect(visibleWidth(single.message)).toBeLessThanOrEqual(80);
		expect(single?.message).toMatch(/^Recalled M1 \(workspace\) · Rewind 日本語.*…$/);
	});

	it("keeps several wide-character titles within the width", async () => {
		const store = memoryStore(cwd);
		store.set({ title: `Rewind 🔥🔥🔥 ${"漢字".repeat(30)}`, author: "agent" });
		store.set({ title: `Rewind ${"ひらがな".repeat(30)} 🚀`, author: "agent" });
		process.stdout.columns = 90;
		const [note] = await recall("rewind checkpoints");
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
			const [note] = await recall("rewind checkpoints");
			await web.emit("ui_notice", { message: note.message, level: note.type }, fakeCtx({ cwd }));
			const texts = (service.getSnapshot().activities ?? [])
				.filter((activity) => activity.kind === "notice")
				.map((activity) => JSON.stringify(activity));
			expect(texts.some((text) => text.includes("Recalled M1 (workspace) · Rewind keeps checkpoints"))).toBe(true);
		} finally {
			await service.dispose();
		}
	});

	it("stays silent in a subagent", async () => {
		memoryStore(cwd).set({ title: "Rewind keeps checkpoints", author: "agent" });
		expect(await recall("rewind checkpoints", true)).toEqual([]);
	});
});

describe("recall notice collapse", () => {
	const many = (n: number) =>
		Array.from({ length: n }, (_, i) => ({ id: i + 1, scope: "workspace", title: `Title number ${i + 1} is long` }));

	it("collapses to ids with '+K more' and the /memory pointer when titles do not fit 80 columns", () => {
		const recalled = many(40);
		const text = recallNotice(
			recalled.map((m) => m.id),
			recalled,
			80,
		);
		expect(text).not.toContain("Title number");
		expect(text).toMatch(/^Recalled 40 memories: M1, /);
		expect(text).toMatch(/\+\d+ more \(\/memory last shows them\)$/);
		expect(visibleWidth(text)).toBeLessThanOrEqual(80);
	});

	it("keeps every title when they fit", () => {
		const recalled = many(2);
		const text = recallNotice(
			recalled.map((m) => m.id),
			recalled,
			120,
		);
		expect(text).toContain("Title number 1 is long");
		expect(text).toContain("Title number 2 is long");
	});
});
