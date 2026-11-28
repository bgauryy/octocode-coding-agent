import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { rewriteSessionFile } from "../../src/core/session-manager/persistence.ts";
import { createSessionState } from "../../src/core/session-manager/state.ts";
import { loadEntriesFromFile } from "../../src/core/session-manager/storage.ts";
import { upgradeOpenedSession } from "../../src/core/session-manager/upgrade-file.ts";
import { upgradeSessionEntries } from "../../src/core/session-manager/upgrade.ts";
import { CONTEXT_NOTICE_TYPE, RUNNING_WORK_TYPE } from "../../src/core/state-notices.ts";

let dir = "";
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "session-upgrade-"));
});
afterEach(() => {
	chmodSync(dir, 0o700);
	rmSync(dir, { recursive: true, force: true });
});

const header = { type: "session", version: 3, id: "s1", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir };
const at = (n: number) => `2026-01-01T00:00:${String(n).padStart(2, "0")}.000Z`;
const user = { role: "user", content: "hello", timestamp: 1 };
const assistant = { role: "assistant", content: [{ type: "text", text: "hi" }], timestamp: 2 };
const bash = {
	role: "bashExecution",
	command: "ls",
	output: "a",
	fullOutput: "a\nb\nc",
	exitCode: 0,
	cancelled: false,
	truncated: true,
	timestamp: 3,
};

/** One session of every old form next to current forms; `old` lists the ids whose entries must change. */
function fixture() {
	const entries = [
		header,
		{ type: "message", id: "m1", parentId: null, timestamp: at(1), message: user },
		{ type: "message", id: "m2", parentId: "m1", timestamp: at(2), message: assistant },
		{ type: "message", id: "m3", parentId: "m2", timestamp: at(3), message: bash },
		// Old notices: no provenance, before any compaction.
		{
			type: "custom_message",
			id: "n1",
			parentId: "m3",
			timestamp: at(4),
			customType: CONTEXT_NOTICE_TYPE,
			content: "half",
			display: false,
			details: { band: 0.5 },
		},
		{
			type: "custom_message",
			id: "n2",
			parentId: "n1",
			timestamp: at(5),
			customType: RUNNING_WORK_TYPE,
			content: "B7",
			display: false,
		},
		// Old context edits: a string for blocks content.
		{
			type: "context_edit",
			id: "e1",
			parentId: "n2",
			timestamp: at(6),
			targetId: "m2",
			replacement: { content: "shorter" },
		},
		// Current forms that must pass untouched.
		{
			type: "context_edit",
			id: "e2",
			parentId: "e1",
			timestamp: at(7),
			targetId: "m1",
			replacement: { content: "string for a user" },
		},
		{
			type: "context_edit",
			id: "e3",
			parentId: "e2",
			timestamp: at(8),
			targetId: "m2",
			replacement: { content: [{ type: "text", text: "blocks" }] },
		},
		{ type: "context_edit", id: "e4", parentId: "e3", timestamp: at(9), targetId: "m2", replacement: null },
		{
			type: "compaction",
			id: "c1",
			parentId: "e4",
			timestamp: at(10),
			summary: "sum",
			firstKeptEntryId: "m3",
			tokensBefore: 10,
		},
		// After the compaction.
		{
			type: "custom_message",
			id: "n3",
			parentId: "c1",
			timestamp: at(11),
			customType: CONTEXT_NOTICE_TYPE,
			content: "later",
			display: false,
			details: { band: 0.75, compactHint: true },
		},
		{
			type: "custom_message",
			id: "n4",
			parentId: "n3",
			timestamp: at(12),
			customType: CONTEXT_NOTICE_TYPE,
			content: "new",
			display: false,
			details: { compactionId: "c1", band: 0.9 },
		},
		{
			type: "custom_message",
			id: "n5",
			parentId: "n4",
			timestamp: at(13),
			customType: "octocode-wake",
			content: "w",
			display: "only",
			details: { events: [{ kind: "k", label: "only a label" }] },
		},
		{ type: "label", id: "l1", parentId: "n5", timestamp: at(14), targetId: "m1", label: "keep" },
	];
	return { entries, old: ["n1", "n2", "e1", "n3"] };
}

const write = (entries: object[]) => {
	const file = join(dir, "s1.jsonl");
	writeFileSync(file, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
	return file;
};
const read = (file: string) =>
	readFileSync(file, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as { id?: string; [key: string]: unknown });

describe("session upgrade on open", () => {
	it("rewrites every old form once and keeps every other entry as it was", () => {
		const { entries, old } = fixture();
		const file = write(entries);

		const manager = SessionManager.open(file, dir);

		const after = read(file);
		expect(after).toHaveLength(entries.length);
		const byId = new Map(after.map((entry) => [entry.id, entry]));
		for (const before of entries) {
			const id = (before as { id?: string }).id;
			if (id === undefined || old.includes(id)) continue;
			expect(byId.get(id), id).toEqual(before);
		}
		expect(after[0]).toEqual(header);
		expect(byId.get("n1")).toMatchObject({ details: { band: 0.5, compactionId: null } });
		expect(byId.get("n2")).toMatchObject({ details: { compactionId: null }, content: "B7" });
		expect(byId.get("e1")).toMatchObject({ replacement: { content: [{ type: "text", text: "shorter" }] } });
		expect(byId.get("n3")).toMatchObject({ details: { band: 0.75, compactHint: true, compactionId: "c1" } });
		// The opened session holds the same entries as the file.
		expect(manager.getEntries().map((entry) => entry.id)).toEqual(
			entries.slice(1).map((entry) => (entry as { id: string }).id),
		);
		expect(manager.getEntry("n1")).toMatchObject({ details: { compactionId: null } });
	});

	it("keeps a backup until the rewrite reads back, then removes it", () => {
		const file = write(fixture().entries);
		SessionManager.open(file, dir);
		expect(readdirSync(dir).filter((name) => name.endsWith(".bak"))).toEqual([]);
		expect(existsSync(`${file}.lock`)).toBe(false);
	});

	it("leaves an upgraded file byte-identical on the next open", () => {
		const file = write(fixture().entries);
		SessionManager.open(file, dir);
		const once = readFileSync(file, "utf8");
		SessionManager.open(file, dir);
		expect(readFileSync(file, "utf8")).toBe(once);
	});

	it("does not touch a file with nothing to upgrade", () => {
		const current = fixture().entries.filter(
			(entry) => !["n1", "n2", "e1", "n3"].includes((entry as { id?: string }).id ?? ""),
		);
		const file = write(current);
		const before = readFileSync(file, "utf8");
		SessionManager.open(file, dir);
		expect(readFileSync(file, "utf8")).toBe(before);
	});

	it("keeps the old file and upgrades in memory when the folder cannot be written", () => {
		const file = write(fixture().entries);
		const before = readFileSync(file, "utf8");
		chmodSync(dir, 0o500);
		const manager = SessionManager.open(file, dir);
		chmodSync(dir, 0o700);
		expect(readFileSync(file, "utf8")).toBe(before);
		expect(manager.getEntry("n1")).toMatchObject({ details: { compactionId: null } });
		expect(readdirSync(dir).filter((name) => name.endsWith(".bak"))).toEqual([]);
	});
});

describe("upgradeOpenedSession read-back", () => {
	const opened = (file: string) => {
		const state = createSessionState(dir, dir, true);
		state.sessionFile = file;
		state.fileEntries = loadEntriesFromFile(file);
		state.fileSize = readFileSync(file).length;
		return state;
	};
	const appended = { type: "message", id: "late", parentId: "m2", timestamp: at(9), message: user };

	it("keeps a record another process appended after the rewrite, and removes the backup", () => {
		const file = write(fixture().entries);
		upgradeOpenedSession(opened(file), file, (state) => {
			rewriteSessionFile(state);
			writeFileSync(file, `${JSON.stringify(appended)}\n`, { flag: "a" });
		});
		expect(read(file).map((entry) => (entry as { id?: string }).id)).toContain("late");
		expect(readdirSync(dir).filter((name) => name.endsWith(".bak"))).toEqual([]);
	});

	it("restores the original and keeps the backup when the rewrite reads back different", () => {
		const file = write(fixture().entries);
		const before = readFileSync(file, "utf8");
		expect(() =>
			upgradeOpenedSession(opened(file), file, () => writeFileSync(file, `${JSON.stringify(header)}\n`)),
		).toThrow(/did not read back as written\. The original was restored/);
		expect(readFileSync(file, "utf8")).toBe(before);
		expect(readdirSync(dir).filter((name) => name.endsWith(".bak"))).toHaveLength(1);
	});
});

describe("upgradeSessionEntries", () => {
	it("returns undefined when nothing is old and never changes its input", () => {
		const { entries } = fixture();
		const copy = structuredClone(entries);
		expect(upgradeSessionEntries(entries as never)).toBeDefined();
		expect(entries).toEqual(copy);
		const upgraded = upgradeSessionEntries(entries as never)!;
		expect(upgradeSessionEntries(upgraded)).toBeUndefined();
	});

	it("leaves a notice whose details is not an object alone", () => {
		const odd = [
			header,
			{
				type: "custom_message",
				id: "x",
				parentId: null,
				timestamp: at(1),
				customType: CONTEXT_NOTICE_TYPE,
				content: "c",
				display: false,
				details: "text",
			},
		];
		expect(upgradeSessionEntries(odd as never)).toBeUndefined();
	});

	it("stamps a notice with the latest compaction on its own branch", () => {
		const branch = [
			header,
			{
				type: "compaction",
				id: "ca",
				parentId: null,
				timestamp: at(1),
				summary: "a",
				firstKeptEntryId: "ca",
				tokensBefore: 1,
			},
			{
				type: "compaction",
				id: "cb",
				parentId: "ca",
				timestamp: at(2),
				summary: "b",
				firstKeptEntryId: "cb",
				tokensBefore: 1,
			},
			{
				type: "custom_message",
				id: "side",
				parentId: "ca",
				timestamp: at(3),
				customType: RUNNING_WORK_TYPE,
				content: "c",
				display: false,
			},
		];
		const upgraded = upgradeSessionEntries(branch as never)!;
		expect(upgraded[3]).toMatchObject({ details: { compactionId: "ca" } });
	});
});
