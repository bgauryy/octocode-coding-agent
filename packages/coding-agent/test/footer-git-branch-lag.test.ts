import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
	mkdirSync(bin);
	writeFileSync(join(bin, "git"), "#!/bin/sh\nsleep 1\necho main\n");
	chmodSync(join(bin, "git"), 0o755);
	process.env.PATH = `${bin}${delimiter}${originalPath ?? ""}`;

	const provider = new FooterDataProvider(repo);
	const started = performance.now();
	provider.getGitBranch();
	const waited = performance.now() - started;
	provider.dispose();
	expect(waited).toBeLessThan(100);
}, 20_000);
