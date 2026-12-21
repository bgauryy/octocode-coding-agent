import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type * as GitRun from "../../src/utils/git-run.ts";
import { tmp } from "./helpers.ts";

/** Moves a ref just before the merge deletes it: a save that landed after the merge read it. */
const hooks = vi.hoisted(() => ({ beforeDelete: undefined as (() => void) | undefined }));
vi.mock("../../src/utils/git-run.ts", async (importOriginal) => {
	const real = await importOriginal<typeof GitRun>();
	return {
		...real,
		gitQuiet: (cwd: string, args: readonly string[], options?: GitRun.GitOptions) => {
			if (args[0] === "update-ref" && args[1] === "-d") hooks.beforeDelete?.();
			return real.gitQuiet(cwd, args, options);
		},
	};
});
const { changesInTree, mergeAgent } = await import("../../src/octocode/subagents/worktree-merge.ts");

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
function repo(): string {
	const dir = fs.realpathSync(tmp("octocode-wt-ref-"));
	git(dir, "init", "-q", "-b", "main");
	git(dir, "config", "user.name", "Test");
	git(dir, "config", "user.email", "test@example.com");
	fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
	git(dir, "add", "-A");
	git(dir, "commit", "-q", "-m", "init");
	return dir;
}
/** A commit on `branch` that adds `file`, saved as the agent's ref. */
function saveRef(dir: string, agentId: string, file: string, orphan = false): string {
	const ref = `refs/octocode/${agentId}`;
	git(dir, "checkout", "-q", ...(orphan ? ["--orphan"] : ["-b"]), `tmp-${agentId}`);
	if (orphan) git(dir, "rm", "-rfq", ".");
	fs.writeFileSync(path.join(dir, file), `${agentId}\n`);
	git(dir, "add", "-A");
	git(dir, "commit", "-q", "-m", agentId);
	git(dir, "update-ref", ref, "HEAD");
	git(dir, "checkout", "-q", "main");
	return ref;
}

describe("saved ref merge and comparison", () => {
	it("changesInTree answers false for a ref with no merge base instead of rejecting", async () => {
		const dir = repo();
		saveRef(dir, "orphan-1", "o.txt", true);
		await expect(changesInTree(dir, "orphan-1")).resolves.toBe(false);
	});

	it("changesInTree still sees changes already applied by hand", async () => {
		const dir = repo();
		saveRef(dir, "hand-1", "h.txt");
		fs.writeFileSync(path.join(dir, "h.txt"), "hand-1\n");
		await expect(changesInTree(dir, "hand-1")).resolves.toBe(true);
	});

	it("changesInTree answers false, with no uncaught EPIPE, when git stops reading a large patch early", async () => {
		const dir = repo();
		// A patch far bigger than the pipe buffer whose first file cannot reverse-apply: git exits before reading it all.
		git(dir, "checkout", "-q", "-b", "tmp-big");
		fs.writeFileSync(path.join(dir, "a.txt"), "changed\n");
		for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(dir, `big-${i}.txt`), `${"x".repeat(100_000)}\n`);
		git(dir, "add", "-A");
		git(dir, "commit", "-q", "-m", "big");
		git(dir, "update-ref", "refs/octocode/big-1", "HEAD");
		git(dir, "checkout", "-q", "main");
		fs.writeFileSync(path.join(dir, "a.txt"), "diverged\n");
		const uncaught: unknown[] = [];
		const record = (error: unknown) => uncaught.push(error);
		process.on("uncaughtException", record);
		try {
			await expect(changesInTree(dir, "big-1")).resolves.toBe(false);
			await new Promise((resolve) => setTimeout(resolve, 50));
		} finally {
			process.off("uncaughtException", record);
		}
		expect(uncaught).toEqual([]);
	});

	it("mergeAgent returns ok with a warning when git merge succeeded but a moved ref could not be deleted", async () => {
		const dir = repo();
		const ref = saveRef(dir, "moved-1", "m.txt");
		const later = saveRef(dir, "later-1", "l.txt");
		const newer = git(dir, "rev-parse", later);
		hooks.beforeDelete = () => git(dir, "update-ref", ref, newer);
		try {
			const result = await mergeAgent(dir, "moved-1");
			expect(result.ok).toBe(true);
			expect(result.ref).toBe(ref);
			expect(result.into).toBe("main");
			expect(result.text).toContain(ref);
			expect(result.text).toContain("warning");
		} finally {
			hooks.beforeDelete = undefined;
		}
		expect(fs.existsSync(path.join(dir, "m.txt"))).toBe(true);
		expect(git(dir, "rev-parse", ref)).toBe(newer);
	});

	it("mergeAgent deletes the merged ref when it did not move", async () => {
		const dir = repo();
		const ref = saveRef(dir, "plain-1", "p.txt");
		const result = await mergeAgent(dir, "plain-1");
		expect(result.ok).toBe(true);
		expect(() => git(dir, "rev-parse", "--verify", "--quiet", ref)).toThrow();
	});
});
