import fs from "node:fs";
import path from "node:path";
import type * as GitRun from "../../src/utils/git-run.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { tmp } from "./helpers.ts";

const calls = { count: 0 };
vi.mock("../../src/utils/git-run.ts", async (original) => ({
	...(await original<typeof GitRun>()),
	git: async () => {
		calls.count++;
		throw new Error("git timed out");
	},
}));

const { workspaceGit } = await import("../../src/utils/git-repository.ts");

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

describe("git repository discovery of a layout only Git can read", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		calls.count = 0;
	});

	it("answers unknown at once, asks Git in the background and waits longer after each failure", async () => {
		const repo = tmp("octocode-git-backoff-");
		fs.mkdirSync(path.join(repo, ".git")); // no HEAD: not readable from disk
		let now = 1_000_000;
		vi.spyOn(Date, "now").mockImplementation(() => now);

		expect(workspaceGit(repo)).toBeUndefined();
		await settle();
		expect(calls.count).toBe(1);
		// A burst of synchronous callers (session appends, permission checks) inside the first second shares the failure.
		for (let i = 0; i < 50; i++) workspaceGit(repo);
		await settle();
		expect(calls.count).toBe(1);

		now += 1_001;
		workspaceGit(repo);
		await settle();
		expect(calls.count).toBe(2);
		// The second failure is remembered for 2 s.
		now += 1_500;
		workspaceGit(repo);
		await settle();
		expect(calls.count).toBe(2);
		now += 600;
		workspaceGit(repo);
		await settle();
		expect(calls.count).toBe(3);
	});

	it("looks again at once when the checkout's marker changes", async () => {
		const repo = tmp("octocode-git-backoff-");
		fs.mkdirSync(path.join(repo, ".git"));
		vi.spyOn(Date, "now").mockImplementation(() => 2_000_000);

		expect(workspaceGit(repo)).toBeUndefined();
		await settle();
		expect(calls.count).toBe(1);
		// Replaced by a pointer file: a new inode is a new revision, so the cached failure no longer applies.
		fs.rmSync(path.join(repo, ".git"), { recursive: true });
		fs.writeFileSync(path.join(repo, ".git"), "gitdir: /elsewhere\n");
		workspaceGit(repo);
		await settle();
		expect(calls.count).toBe(2);
	});
});
