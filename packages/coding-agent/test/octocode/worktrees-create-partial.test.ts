import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync } from "node:fs";
import { describeWorktree, ensureWorktree } from "../../src/octocode/worktrees/create.ts";
import { GIT_TEST_ENV, makeRepo, type TestRepo } from "./worktree-fixture.ts";

vi.mock("../../src/octocode/worktrees/include.ts", () => ({
	copyIncluded: async () => {
		throw new Error("disk full");
	},
}));

const saved = { ...process.env };
let repo: TestRepo;
beforeEach(() => {
	Object.assign(process.env, GIT_TEST_ENV);
	repo = makeRepo();
});
afterEach(() => {
	process.env = { ...saved };
	repo.cleanup();
});

describe("ensureWorktree when the include copy fails", () => {
	it("returns the created worktree with a warning naming what failed", async () => {
		const info = await ensureWorktree(repo.root, "auth");
		expect(info.created).toBe(true);
		expect(existsSync(info.path)).toBe(true);
		expect(info.warnings?.join("\n")).toMatch(/\.worktreeinclude.*disk full/);
		expect(describeWorktree(info)).toContain("disk full");
	});
});
