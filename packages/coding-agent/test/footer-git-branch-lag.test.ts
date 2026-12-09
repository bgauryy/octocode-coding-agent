import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { closeDirWatchers } from "@octocodeai/octocode-common/dir-watch";
import { FooterDataProvider } from "../src/core/footer-data-provider.ts";

const originalPath = process.env.PATH;
const folders: string[] = [];
afterEach(() => {
	process.env.PATH = originalPath;
	closeDirWatchers();
	for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

it("never waits for git on the render path when HEAD names no branch (reftable)", async () => {
	const root = mkdtempSync(join(tmpdir(), "footer-git-lag-"));
	folders.push(root);
	const repo = join(root, "repo");
	mkdirSync(join(repo, ".git"), { recursive: true });
	writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/.invalid\n");
	// A git that answers after a second, as one on a network filesystem can.
	const bin = join(root, "bin");
	const finished = join(root, "git-finished");
	mkdirSync(bin);
	writeFileSync(join(bin, "git"), `#!/bin/sh\nsleep 1\ntouch "${finished}"\necho main\n`);
	chmodSync(join(bin, "git"), 0o755);
	process.env.PATH = `${bin}${delimiter}${originalPath ?? ""}`;

	const provider = new FooterDataProvider(repo);
	provider.getGitBranch();
	// The call returned while git was still running: had it waited, git would have finished first.
	const waited = existsSync(finished);
	provider.dispose();
	expect(waited).toBe(false);
}, 20_000);
