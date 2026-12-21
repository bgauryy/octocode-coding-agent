import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jobs } from "../../../db/src/api.ts";
import { loadSqlite } from "../../../db/src/sqlite.ts";
import { workspaceDb } from "../../src/storage/workspace-database.ts";
import { BashJobs } from "../../src/octocode/files/bash-jobs.ts";
import { JobLedger } from "../../src/octocode/files/bash-jobs/ledger.ts";
import type { BashJob } from "../../src/octocode/files/bash-jobs/types.ts";
import { backgroundJoins } from "../../src/octocode/native/tools/bash/background-joins.ts";
import { fakeHost } from "./fake-host.ts";

describe("JobLedger SQLite busy retry and non-rejecting end", () => {
	const dirs: string[] = [];

	afterEach(() => {
		for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
	});

	function makeWorkspace(): { cwd: string; env: NodeJS.ProcessEnv } {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "job-ledger-busy-"));
		dirs.push(root);
		const cwd = path.join(root, "repo");
		const agentDir = path.join(root, "agent");
		fs.mkdirSync(cwd, { recursive: true });
		fs.mkdirSync(agentDir, { recursive: true });
		return { cwd, env: { ...process.env, OCTOCODE_CODING_AGENT_DIR: agentDir } };
	}

	function fakeJob(cwd: string, id = "bash-1"): BashJob {
		return {
			id,
			command: "echo hi",
			cwd,
			pid: process.pid,
			log: path.join(cwd, `${id}.log`),
			startedAt: 1_000,
			done: Promise.resolve({ code: 0, signal: null, seconds: 1 }),
		};
	}

	it("waits asynchronously for a contended SQLite write lock in record() and end()", async () => {
		const { cwd, env } = makeWorkspace();
		const { agent: db } = workspaceDb(cwd, env);
		const { DatabaseSync } = loadSqlite();
		const peer = new DatabaseSync(db.file);
		const ledger = new JobLedger(() => "sess-1", env);
		const job = fakeJob(cwd);

		try {
			// Hold a write lock from a peer connection while JobLedger.record() runs.
			peer.exec("BEGIN IMMEDIATE");
			const releaseRecord = setTimeout(() => peer.exec("COMMIT"), 40);
			await ledger.record(job, "sable-tiger");
			clearTimeout(releaseRecord);

			expect(jobs.bySessionJob(db.db, "sess-1", "bash-1")?.state).toBe("running");

			// Hold a write lock again while JobLedger.end() runs.
			peer.exec("BEGIN IMMEDIATE");
			const releaseEnd = setTimeout(() => peer.exec("COMMIT"), 40);
			const ended = await ledger.end(job, { code: 0, signal: null, seconds: 2 }, 3_000);
			clearTimeout(releaseEnd);

			expect(ended).toBe(true);
			expect(jobs.bySessionJob(db.db, "sess-1", "bash-1")).toMatchObject({
				state: "finished",
				exit_code: 0,
				ended_at: 3_000,
			});
		} finally {
			try {
				peer.exec("ROLLBACK");
			} catch {
				// Already committed.
			}
			peer.close();
		}
	});

	it("never rejects unhandled in backgroundJoins.end when the database write fails", async () => {
		const { cwd } = makeWorkspace();
		const host = fakeHost();
		const bashJobs = new BashJobs(cwd);
		const warnings: string[] = [];
		const rows = backgroundJoins(
			host.api,
			bashJobs,
			() => "sess-2",
			() => false,
			(text) => warnings.push(text),
		);
		const spy = vi.spyOn(JobLedger.prototype, "end").mockRejectedValueOnce(new Error("database is locked"));
		try {
			await expect(rows.end(fakeJob(cwd, "bash-9"), { code: 0, signal: null, seconds: 1 })).resolves.toBeUndefined();
			expect(warnings).toEqual(["Recording exit of job bash-9 failed: database is locked"]);
		} finally {
			spy.mockRestore();
			rows.stop();
		}
	});
});
