import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MAIN_THREAD_WAIT_MS } from "../../../db/src/sqlite.ts";
import { addTrust, removeTrust } from "../../src/octocode/trust/manage.ts";
import { openAgentDb } from "../../src/storage/database.ts";
import {
	grantFolder,
	grantFolderWhenReady,
	listFolderGrants,
	revokeWorktreeGrantWhenReady,
} from "../../src/octocode/trust/grants.ts";

const stops: (() => void)[] = [];
afterEach(() => {
	for (const stop of stops.splice(0)) stop();
});

describe("worktree trust records while another process holds the write lock", () => {
	it("records and revokes after the lock frees instead of failing on the main-thread cap", async () => {
		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "trust-lock-")));
		stops.push(() => fs.rmSync(root, { recursive: true, force: true }));
		const db = openAgentDb(path.join(root, "agent.db"));
		stops.push(() => db.close());
		const options = { home: path.join(root, "home"), db, env: { ...process.env } };
		const folder = path.join(root, "project", "wt");
		fs.mkdirSync(folder, { recursive: true });

		const holder = spawn(
			process.execPath,
			[
				"-e",
				`const { DatabaseSync } = require("node:sqlite");
				 const db = new DatabaseSync(${JSON.stringify(db.file)});
				 db.exec("PRAGMA journal_mode=WAL; BEGIN IMMEDIATE"); process.stdout.write("held\\n");
				 setTimeout(() => db.exec("COMMIT"), 800);`,
			],
			{ stdio: ["ignore", "pipe", "inherit"] },
		);
		stops.push(() => holder.exitCode === null && holder.kill());
		await new Promise<void>((resolve) => holder.stdout.once("data", () => resolve()));

		const started = performance.now();
		await grantFolderWhenReady(folder, "folder", { source: "worktree", surface: "test" }, options);
		expect(performance.now() - started).toBeGreaterThan(MAIN_THREAD_WAIT_MS);
		expect(listFolderGrants(options).filter((row) => row.revokedAt === undefined)).toHaveLength(1);

		await revokeWorktreeGrantWhenReady(folder, undefined, options);
		expect(listFolderGrants(options).filter((row) => row.revokedAt === undefined)).toHaveLength(0);
	});

	it("lets /trust add and remove outwait the lock and still convert real failures", async () => {
		const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "trust-lock-")));
		stops.push(() => fs.rmSync(root, { recursive: true, force: true }));
		const db = openAgentDb(path.join(root, "agent.db"));
		stops.push(() => db.close());
		const options = { home: path.join(root, "home"), db, env: { ...process.env } };
		const folder = path.join(root, "project");
		fs.mkdirSync(folder, { recursive: true });
		const hold = async (ms: number) => {
			const holder = spawn(
				process.execPath,
				[
					"-e",
					`const { DatabaseSync } = require("node:sqlite");
					 const db = new DatabaseSync(${JSON.stringify(db.file)});
					 db.exec("PRAGMA journal_mode=WAL; BEGIN IMMEDIATE"); process.stdout.write("held\\n");
					 setTimeout(() => db.exec("COMMIT"), ${ms});`,
				],
				{ stdio: ["ignore", "pipe", "inherit"] },
			);
			stops.push(() => holder.exitCode === null && holder.kill());
			await new Promise<void>((resolve) => holder.stdout.once("data", () => resolve()));
		};

		await hold(800);
		// The synchronous call gives up at the main-thread cap: the reason /trust waits on a timer instead.
		expect(() => grantFolder(folder, "folder", { source: "command", surface: "cli" }, options)).toThrow(/locked/);
		const granted = await addTrust(folder, "folder", "cli", options);
		expect(granted.path).toBe(folder);
		const [row] = listFolderGrants(options).filter((each) => each.revokedAt === undefined);
		expect(row).toBeDefined();

		await hold(800);
		await removeTrust(row, options);
		expect(listFolderGrants(options).filter((each) => each.revokedAt === undefined)).toHaveLength(0);
		await expect(removeTrust(row, options)).rejects.toThrow(/already removed/);
	});
});
