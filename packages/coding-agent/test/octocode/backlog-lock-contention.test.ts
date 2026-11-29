import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAIN_THREAD_WAIT_MS } from "../../../db/src/sqlite.ts";
import { openAgentDb } from "../../src/storage/database.ts";
import { applyBoardWrite } from "../../src/octocode/backlog/web-commands.ts";
import { claimConsolidationWhenReady } from "../../src/octocode/memory/file/lease.ts";
import { MemoryStore } from "../../src/octocode/memory/store.ts";
import { fixtureBacklog } from "./backlog-fixture.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
	for (const undo of cleanup.splice(0)) undo();
});

/** Another process holding the write lock of `file` for `ms`. */
async function holdLock(file: string, ms: number): Promise<void> {
	const holder = spawn(
		process.execPath,
		[
			"-e",
			`const { DatabaseSync } = require("node:sqlite");
			 const db = new DatabaseSync(${JSON.stringify(file)});
			 db.exec("PRAGMA journal_mode=WAL; BEGIN IMMEDIATE"); process.stdout.write("held\\n");
			 setTimeout(() => { db.exec("COMMIT"); }, ${ms});`,
		],
		{ stdio: ["ignore", "pipe", "inherit"] },
	);
	cleanup.push(() => holder.exitCode === null && holder.kill());
	await new Promise<void>((resolve) => holder.stdout.once("data", () => resolve()));
}

describe("a user write while another process holds the database lock", () => {
	it("waits on a timer past the main-thread cap, keeps the event loop running and then succeeds", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lock-contention-"));
		cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
		const db = openAgentDb(path.join(dir, "db"));
		cleanup.push(() => db.close());
		const store = fixtureBacklog(() => db, "repo");
		const item = store.add({ title: "Claim me", goal: "g", why: "w", createdBy: "other" }, { id: "other" });
		await holdLock(db.file, 1000);

		let ticks = 0;
		let longest = 0;
		let last = performance.now();
		const timer = setInterval(() => {
			const now = performance.now();
			longest = Math.max(longest, now - last);
			last = now;
			ticks += 1;
		}, 10);
		const started = performance.now();
		let outcome;
		try {
			outcome = await applyBoardWrite(
				store,
				{ op: "update", id: item.ref, state: "ongoing", version: item.version },
				"session",
			);
		} finally {
			clearInterval(timer);
		}
		expect(outcome).toMatchObject({ ok: true });
		expect(store.get(item.ref)?.state).toBe("ongoing");
		expect(performance.now() - started).toBeGreaterThan(MAIN_THREAD_WAIT_MS);
		expect(ticks).toBeGreaterThan(30);
		expect(longest).toBeLessThan(MAIN_THREAD_WAIT_MS + 150);
	});

	it("lets a memory save outwait the lock the same way", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lock-contention-"));
		cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
		const db = openAgentDb(path.join(dir, "db"));
		cleanup.push(() => db.close());
		const store = new MemoryStore(db, "repo");
		await holdLock(db.file, 600);
		let longest = 0;
		let last = performance.now();
		const timer = setInterval(() => {
			const now = performance.now();
			longest = Math.max(longest, now - last);
			last = now;
		}, 10);
		try {
			const { memory } = await store.whenReady(() => store.set({ title: "Kept", body: "text", author: "user" }));
			expect(store.get(memory.id)?.title).toBe("Kept");
		} finally {
			clearInterval(timer);
		}
		expect(longest).toBeLessThan(MAIN_THREAD_WAIT_MS + 150);
	});

	it("lets the memory consolidation lease be taken and released while the lock is held", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lock-contention-"));
		cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
		const db = openAgentDb(path.join(dir, "db"));
		cleanup.push(() => db.close());
		fixtureBacklog(() => db, "repo");
		const file = { scope: "workspace" as const, path: path.join(dir, "MEMORY.md"), root: dir };
		await holdLock(db.file, 600);
		const claim = await claimConsolidationWhenReady(db, "repo", file);
		expect(claim.ok).toBe(true);
		if (!claim.ok) return;
		await holdLock(db.file, 600);
		await claim.releaseWhenReady(true);
		expect((await claimConsolidationWhenReady(db, "repo", file, Date.now() + 1000)).ok).toBe(false);
	});
});
