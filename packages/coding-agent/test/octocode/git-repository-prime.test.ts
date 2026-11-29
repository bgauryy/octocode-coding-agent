import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { canonicalPath } from "@octocodeai/octocode-common/canonical-path";
import { primeRepository, repoKey, workspaceGit, workspaceRoot } from "../../src/utils/git-repository.ts";
import { tmp } from "./helpers.ts";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function repository(): string {
	const repo = fs.realpathSync(tmp("octocode-git-prime-"));
	git(repo, "init", "-q");
	git(repo, "-c", "user.email=a@b", "-c", "user.name=n", "commit", "--allow-empty", "-q", "-m", "x");
	return repo;
}

describe("repository discovery without a process", () => {
	it("a cold synchronous lookup reads the .git directory and matches git rev-parse", () => {
		const repo = repository();
		expect(workspaceGit(repo)).toEqual({
			commonDir: canonicalPath(git(repo, "rev-parse", "--absolute-git-dir")),
			linkedWorktree: false,
		});
		expect(repoKey(repo).root).toBe(repo);
		expect(workspaceRoot(repo)).toBe(repo);
	});

	it("a linked worktree resolves its shared dir and top level like git does", () => {
		const repo = repository();
		const linked = path.join(fs.realpathSync(tmp("octocode-git-linked-")), "wt");
		git(repo, "worktree", "add", "-q", linked);
		const expected = canonicalPath(git(linked, "rev-parse", "--path-format=absolute", "--git-common-dir"));
		expect(workspaceGit(linked)).toEqual({ commonDir: expected, linkedWorktree: true });
		expect(repoKey(linked)).toMatchObject({ key: expected, root: fs.realpathSync(linked) });
	});

	it("primeRepository leaves the lookup answered from the cache", async () => {
		const repo = repository();
		await primeRepository(repo);
		expect(workspaceGit(repo)).toMatchObject({ linkedWorktree: false });
	});

	it("does not resolve a checkout the current user does not own; Git decides, as it would", async () => {
		const repo = repository();
		const uid = process.getuid?.() ?? 0;
		const spy = vi.spyOn(process, "getuid").mockReturnValue(uid + 1);
		try {
			expect(workspaceGit(repo)).toBeUndefined();
		} finally {
			spy.mockRestore();
		}
		// The background Git (run as the real owner) answers for the next lookup.
		await vi.waitFor(() => expect(workspaceGit(repo)).toMatchObject({ linkedWorktree: false }), { timeout: 30_000 });
	});
});
