import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../src/db.ts";
import { splitBackupPath } from "../src/schema-split.ts";
import { tmp } from "./helpers.ts";
import { count, dirOf, openMachine, rows, version12, versionOf, where, write } from "./split-fixture.ts";

describe("the split keeps what a workspace file indexes and records", () => {
	it("files the items it moved in the full-text index of their workspace file", () => {
		const file = version12();
		openMachine(file).close();
		const repo = path.join(dirOf(file), "main.db");
		const hits = rows<{ rowid: number }>(repo, "SELECT rowid FROM backlog_fts WHERE backlog_fts MATCH 'item'");
		const items = rows<{ id: number }>(repo, "SELECT id FROM backlog ORDER BY id");
		expect(items).toHaveLength(2);
		expect(hits.map((row) => row.rowid).sort((a, b) => a - b)).toEqual(
			items.map((row) => row.id).sort((a, b) => a - b),
		);
	});

	it("moves item_usage and backlog_state_spans with their workspaces", () => {
		const file = version12();
		write(
			file,
			`INSERT INTO item_usage (workspace_id, item_seq, task_seq, session_id, basis, requests, input, output, cache_read,
				cache_write, cost, unpriced, first_at, last_at) VALUES ('main', 1, 0, 's-main', 'task', 1, 1, 1, 0, 0, 0.5, 0, 1, 1),
				('solo', 1, 0, 's-solo', 'task', 1, 1, 1, 0, 0, 0.5, 0, 1, 1)`,
		);
		expect(count(file, "backlog_state_spans")).toBe(3);
		openMachine(file).close();
		const repo = path.join(dirOf(file), "main.db");
		const solo = path.join(dirOf(file), "solo.db");
		expect([count(repo, "item_usage"), count(solo, "item_usage")]).toEqual([1, 1]);
		expect([count(repo, "backlog_state_spans"), count(solo, "backlog_state_spans")]).toEqual([2, 1]);
		expect([count(file, "item_usage"), count(file, "backlog_state_spans")]).toEqual([0, 0]);
	});

	it("moves record_anchors rows with their workspaces instead of stranding them in workspaces.db", () => {
		const file = version12();
		write(
			file,
			`CREATE TABLE IF NOT EXISTS record_anchors (
				workspace_id TEXT NOT NULL,
				store TEXT NOT NULL CHECK(store IN ('backlog','compaction')),
				record_id TEXT NOT NULL,
				anchor TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				anchor_lc TEXT NOT NULL DEFAULT '',
				session_id TEXT,
				PRIMARY KEY (workspace_id, store, record_id, anchor)) WITHOUT ROWID;
			INSERT INTO record_anchors (workspace_id, store, record_id, anchor, created_at, anchor_lc) VALUES
				('main', 'backlog', 'B1', 'src/app.ts:10', 1, 'src/app.ts:10'),
				('solo', 'backlog', 'B1', 'src/solo.ts:4', 2, 'src/solo.ts:4')`,
		);
		openMachine(file).close();
		const repo = path.join(dirOf(file), "main.db");
		const solo = path.join(dirOf(file), "solo.db");
		expect([count(repo, "record_anchors"), count(solo, "record_anchors")]).toEqual([1, 1]);
		expect(count(file, "record_anchors")).toBe(0);
	});

	it("writes no backup and no workspace file when a new, empty file is opened with a workspace folder", () => {
		const file = path.join(tmp(), "workspaces.db");
		openMachine(file).close();
		expect(fs.existsSync(splitBackupPath(file))).toBe(false);
		expect(fs.existsSync(dirOf(file))).toBe(false);
		expect(versionOf(file)).toBe(13);
		expect(rows(file, "SELECT value FROM meta WHERE key = 'workspace_split'")).toEqual([{ value: "done" }]);
		// A second open finds the file split and changes nothing.
		openDatabase(where(file, { workspaceDir: dirOf(file) })).close();
		expect(fs.existsSync(splitBackupPath(file))).toBe(false);
	});
});
