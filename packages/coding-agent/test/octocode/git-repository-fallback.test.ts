import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as GitRun from "../../src/utils/git-run.ts";
import { tmp } from "./helpers.ts";

const git = vi.hoisted(() => ({
	calls: [] as string[][],
	release: undefined as (() => void) | undefined,
	answer: [] as string[],
}));
vi.mock("../../src/utils/git-run.ts", async (original) => ({
	...(await original<typeof GitRun>()),
	git: async (_cwd: string, args: string[]) => {
		git.calls.push(args);
		await new Promise<void>((resolve) => {
			git.release = resolve;
		});
		return git.answer.join("\n");
	},
}));

const { primeRepository, repoKey, workspaceGit } = await import("../../src/utils/git-repository.ts");

/** A checkout whose `.git` entry only Git can read: a pointer to a gitdir that has no `HEAD`. */
function unreadableLayout(): { root: string; common: string } {
	const root = fs.realpathSync(tmp("octocode-git-fallback-"));
	const admin = path.join(root, "elsewhere");
	fs.mkdirSync(admin);
	fs.writeFileSync(path.join(root, ".git"), `gitdir: ${admin}\n`);
	git.answer = [admin, admin, root];
	return { root, common: admin };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

describe("repository discovery that falls back to an asynchronous Git", () => {
	afterEach(() => {
		git.calls.length = 0;
		git.release = undefined;
	});

	it("resolves a layout the disk path cannot read through git, without blocking the first call", async () => {
		const { root, common } = unreadableLayout();
		expect(workspaceGit(root)).toBeUndefined();
		await tick();
		expect(git.calls).toHaveLength(1);
		git.release?.();
		await tick();
		expect(workspaceGit(root)).toEqual({ commonDir: common, linkedWorktree: false });
		expect(repoKey(root)).toMatchObject({ key: common, root });
	});

	it("shares one pending rev-parse between concurrent cold calls", async () => {
		const { root } = unreadableLayout();
		for (let i = 0; i < 20; i++) workspaceGit(root);
		const primed = primeRepository(root);
		await tick();
		expect(git.calls).toHaveLength(1);
		git.release?.();
		await primed;
	});

	it("primeRepository waits for git, then repoKey and workspaceGit answer from the cache without spawning", async () => {
		const { root, common } = unreadableLayout();
		const primed = primeRepository(root);
		await tick();
		git.release?.();
		await primed;
		const spawned = git.calls.length;
		expect(spawned).toBe(1);
		expect(workspaceGit(root)).toEqual({ commonDir: common, linkedWorktree: false });
		expect(repoKey(root).key).toBe(common);
		await tick();
		expect(git.calls).toHaveLength(spawned);
	});
});
