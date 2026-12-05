import { execFile, spawnSync } from "node:child_process";
import fs, { existsSync, type FSWatcher, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

let resolvedBranch = "main";

vi.mock("child_process", () => ({
	execFile: vi.fn(
		(
			_command: string,
			args: readonly string[],
			_options: unknown,
			callback: (error: Error | null, stdout: string, stderr: string) => void,
		) => {
			if (args[1] === "symbolic-ref") {
				setTimeout(
					() =>
						callback(resolvedBranch ? null : new Error("detached"), resolvedBranch ? `${resolvedBranch}\n` : "", ""),
					0,
				);
				return;
			}
			setTimeout(() => callback(new Error("unsupported"), "", ""), 0);
		},
	),
	spawnSync: vi.fn((_command: string, args: readonly string[]) => {
		if (args[1] === "symbolic-ref") {
			return { status: resolvedBranch ? 0 : 1, stdout: resolvedBranch ? `${resolvedBranch}\n` : "", stderr: "" };
		}
		return { status: 1, stdout: "", stderr: "" };
	}),
}));

import { closeDirWatchers, useDirWatchThread } from "@octocodeai/octocode-common/dir-watch";
import { serveDirWatch } from "@octocodeai/octocode-common/dir-watch-serve";
import { FooterDataProvider } from "../src/core/footer-data-provider.ts";

type WorktreeFixture = {
	worktreeDir: string;
	reftableDir: string;
};

function createPlainReftableRepo(tempDir: string): string {
	const repoDir = join(tempDir, "repo");
	mkdirSync(join(repoDir, ".git", "reftable"), { recursive: true });
	writeFileSync(join(repoDir, ".git", "HEAD"), "ref: refs/heads/.invalid\n");
	return repoDir;
}

function createPlainRepo(tempDir: string): string {
	const repoDir = join(tempDir, "repo");
	mkdirSync(join(repoDir, ".git"), { recursive: true });
	writeFileSync(join(repoDir, ".git", "HEAD"), "ref: refs/heads/main\n");
	return repoDir;
}

function createReftableWorktree(tempDir: string): WorktreeFixture {
	const repoDir = join(tempDir, "repo");
	const commonGitDir = join(repoDir, ".git");
	const gitDir = join(commonGitDir, "worktrees", "src");
	const worktreeDir = join(tempDir, "worktree");
	const reftableDir = join(commonGitDir, "reftable");

	mkdirSync(gitDir, { recursive: true });
	mkdirSync(reftableDir, { recursive: true });
	mkdirSync(worktreeDir, { recursive: true });

	writeFileSync(join(worktreeDir, ".git"), `gitdir: ${gitDir}\n`);
	writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/.invalid\n");
	writeFileSync(join(gitDir, "commondir"), "../..\n");
	writeFileSync(join(reftableDir, "tables.list"), "0\n");

	return { worktreeDir, reftableDir };
}

/** The native watchers the shared directory watcher opened, by directory: the footer holds only a stop function. */
const nativeWatchers = new Map<string, FSWatcher>();
const nativeOrder: FSWatcher[] = [];
const reftableWatcherOf = (provider: FooterDataProvider): FSWatcher | undefined => {
	const { gitPaths } = provider as unknown as { gitPaths: { commonGitDir: string } };
	return nativeWatchers.get(join(gitPaths.commonGitDir, "reftable"));
};

/** The first read of a reftable repository answers at once with no branch; git names it off the render path. */
async function settledBranch(provider: FooterDataProvider, branch: string): Promise<void> {
	expect(provider.getGitBranch()).toBeNull();
	if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(5);
	else await waitFor(() => provider.getGitBranch() === branch);
	expect(provider.getGitBranch()).toBe(branch);
}

function emitReftableChange(provider: FooterDataProvider): void {
	const reftableWatcher = reftableWatcherOf(provider);
	expect(reftableWatcher).toBeDefined();
	reftableWatcher?.emit("change", "change", "tables.list");
}

async function waitFor(condition: () => boolean, timeoutMs = 3000): Promise<void> {
	const startedAt = Date.now();
	while (!condition()) {
		if (Date.now() - startedAt > timeoutMs) {
			throw new Error("Timed out waiting for condition");
		}
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

describe("FooterDataProvider reftable branch detection", () => {
	let originalCwd: string;
	let tempDir: string;

	beforeEach(() => {
		originalCwd = process.cwd();
		tempDir = mkdtempSync(join(tmpdir(), "footer-data-provider-"));
		resolvedBranch = "main";
		vi.mocked(spawnSync).mockClear();
		vi.mocked(execFile).mockClear();
		useDirWatchThread((deliver) => ({ post: serveDirWatch(deliver) }));
		nativeWatchers.clear();
		nativeOrder.length = 0;
		const real = fs.watch.bind(fs) as (...args: unknown[]) => FSWatcher;
		vi.spyOn(fs, "watch").mockImplementation(((directory: string, ...rest: unknown[]) => {
			const watcher = real(directory, ...rest);
			nativeWatchers.set(String(directory), watcher);
			nativeOrder.push(watcher);
			return watcher;
		}) as typeof fs.watch);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		closeDirWatchers();
		useDirWatchThread(undefined);
		process.chdir(originalCwd);
		if (tempDir && existsSync(tempDir)) {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("uses HEAD directly in a regular repo from a nested directory", () => {
		const repoDir = createPlainRepo(tempDir);
		const nestedDir = join(repoDir, "src", "nested");
		mkdirSync(nestedDir, { recursive: true });
		process.chdir(nestedDir);

		const provider = new FooterDataProvider(nestedDir);
		try {
			expect(provider.getGitBranch()).toBe("main");
			expect(vi.mocked(spawnSync)).not.toHaveBeenCalled();
		} finally {
			provider.dispose();
		}
	});

	it("resolves the branch via git when HEAD is .invalid in a reftable repo", async () => {
		const repoDir = createPlainReftableRepo(tempDir);
		process.chdir(repoDir);

		const provider = new FooterDataProvider(repoDir);
		try {
			await settledBranch(provider, "main");
			expect(vi.mocked(spawnSync)).not.toHaveBeenCalled();
			expect(vi.mocked(execFile)).toHaveBeenCalledWith(
				"git",
				["--no-optional-locks", "symbolic-ref", "--quiet", "--short", "HEAD"],
				expect.objectContaining({ cwd: expect.stringMatching(/repo$/), encoding: "utf8" }),
				expect.any(Function),
			);
		} finally {
			provider.dispose();
		}
	});

	it("resolves the branch via git in a reftable-backed worktree and reuses the signature cache across providers", async () => {
		const { worktreeDir } = createReftableWorktree(tempDir);
		process.chdir(worktreeDir);

		const provider = new FooterDataProvider(worktreeDir);
		const second = new FooterDataProvider(worktreeDir);
		try {
			await settledBranch(provider, "main");
			vi.mocked(execFile).mockClear();
			expect(second.getGitBranch()).toBe("main");
			expect(vi.mocked(execFile)).not.toHaveBeenCalled();
		} finally {
			provider.dispose();
			second.dispose();
		}
	});

	it("treats an unresolved .invalid reftable HEAD as detached", async () => {
		const repoDir = createPlainReftableRepo(tempDir);
		process.chdir(repoDir);
		resolvedBranch = "";

		const provider = new FooterDataProvider(repoDir);
		try {
			await settledBranch(provider, "detached");
		} finally {
			provider.dispose();
		}
	});

	// Drive debounce behavior explicitly; native fs.watch delivery can race watcher startup.
	it("does not notify listeners when reftable updates keep the same branch", async () => {
		vi.useFakeTimers();
		const { worktreeDir, reftableDir } = createReftableWorktree(tempDir);
		process.chdir(worktreeDir);

		const provider = new FooterDataProvider(worktreeDir);
		try {
			await settledBranch(provider, "main");
			vi.mocked(execFile).mockClear();
			const onBranchChange = vi.fn();
			provider.onBranchChange(onBranchChange);

			writeFileSync(join(reftableDir, "tables.list"), "changed\n");
			emitReftableChange(provider);
			await vi.advanceTimersByTimeAsync(501);

			expect(vi.mocked(execFile)).toHaveBeenCalledTimes(1);
			expect(vi.mocked(spawnSync)).not.toHaveBeenCalled();
			expect(provider.getGitBranch()).toBe("main");
			expect(onBranchChange).not.toHaveBeenCalled();
		} finally {
			provider.dispose();
			vi.useRealTimers();
		}
	});

	it("debounces rapid reftable updates into a single async refresh", async () => {
		vi.useFakeTimers();
		const { worktreeDir, reftableDir } = createReftableWorktree(tempDir);
		process.chdir(worktreeDir);

		const provider = new FooterDataProvider(worktreeDir);
		try {
			await settledBranch(provider, "main");
			vi.mocked(execFile).mockClear();

			writeFileSync(join(reftableDir, "tables.list"), "changed\n");
			emitReftableChange(provider);
			emitReftableChange(provider);
			emitReftableChange(provider);
			await vi.advanceTimersByTimeAsync(499);
			expect(vi.mocked(execFile)).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(2);
			expect(vi.mocked(execFile)).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(650);
			expect(vi.mocked(execFile)).toHaveBeenCalledTimes(1);
		} finally {
			provider.dispose();
			vi.useRealTimers();
		}
	});

	it("skips duplicate watcher events when the git state is unchanged and refreshes again once it changes", async () => {
		vi.useFakeTimers();
		const { worktreeDir, reftableDir } = createReftableWorktree(tempDir);
		process.chdir(worktreeDir);

		const provider = new FooterDataProvider(worktreeDir);
		try {
			await settledBranch(provider, "main");
			vi.mocked(execFile).mockClear();

			writeFileSync(join(reftableDir, "tables.list"), "0b\n");
			emitReftableChange(provider);
			await vi.advanceTimersByTimeAsync(501);
			expect(vi.mocked(execFile)).toHaveBeenCalledTimes(1);

			// A late duplicate event for the same on-disk state does not spawn git again.
			emitReftableChange(provider);
			await vi.advanceTimersByTimeAsync(501);
			expect(vi.mocked(execFile)).toHaveBeenCalledTimes(1);

			writeFileSync(join(reftableDir, "tables.list"), "1\n");
			emitReftableChange(provider);
			await vi.advanceTimersByTimeAsync(501);
			expect(vi.mocked(execFile)).toHaveBeenCalledTimes(2);
		} finally {
			provider.dispose();
			vi.useRealTimers();
		}
	});

	it("updates the cached branch when the reftable directory changes", async () => {
		const { worktreeDir, reftableDir } = createReftableWorktree(tempDir);
		process.chdir(worktreeDir);

		const provider = new FooterDataProvider(worktreeDir);
		try {
			await settledBranch(provider, "main");
			const internals = provider as unknown as {
				refreshTimer: unknown;
				refreshInFlight: boolean;
			};

			// Native watchers arm asynchronously and can miss changes made right after creation, so
			// prove the reftable watcher is live by rewriting one throwaway file before making the real change.
			let watcherEvents = 0;
			reftableWatcherOf(provider)?.on("change", () => {
				watcherEvents++;
			});
			for (let probe = 0; watcherEvents === 0; probe++) {
				writeFileSync(join(reftableDir, "probe.ref"), `probe ${probe}\n`);
				await new Promise((resolve) => setTimeout(resolve, 50));
				if (probe > 600) throw new Error("reftable watcher never reported a change");
			}
			// Let the probe-triggered refresh finish; the branch is still main, so nothing is notified.
			await waitFor(() => vi.mocked(execFile).mock.calls.length >= 1, 10_000);
			await waitFor(() => !internals.refreshTimer && !internals.refreshInFlight, 10_000);
			expect(provider.getGitBranch()).toBe("main");

			vi.mocked(execFile).mockClear();
			resolvedBranch = "foo";
			const onBranchChange = vi.fn();
			provider.onBranchChange(onBranchChange);

			writeFileSync(join(reftableDir, "tables.list"), "1\n");
			// Real fs watcher events can arrive late under full-suite load.
			await waitFor(() => provider.getGitBranch() === "foo", 10_000);
			// Stay past the debounce window so a duplicate refresh would be counted.
			await new Promise((resolve) => setTimeout(resolve, 700));

			expect(vi.mocked(execFile)).toHaveBeenCalledTimes(1);
			expect(provider.getGitBranch()).toBe("foo");
			expect(onBranchChange).toHaveBeenCalledTimes(1);
		} finally {
			provider.dispose();
		}
	});

	it("retries git watchers 5 seconds after an async fs.watch error", async () => {
		vi.useFakeTimers();
		const repoDir = createPlainRepo(tempDir);
		process.chdir(repoDir);

		const provider = new FooterDataProvider(repoDir);
		try {
			const providerWithInternals = provider as unknown as {
				headWatcher: (() => void) | null;
			};
			expect(providerWithInternals.headWatcher).not.toBeNull();
			const originalWatcher = nativeOrder.at(-1);
			expect(originalWatcher?.listenerCount("error")).toBeGreaterThan(0);

			originalWatcher?.emit("error", new Error("simulated EMFILE"));
			expect(providerWithInternals.headWatcher).toBeNull();

			await vi.advanceTimersByTimeAsync(4999);
			expect(providerWithInternals.headWatcher).toBeNull();

			await vi.advanceTimersByTimeAsync(1);
			expect(providerWithInternals.headWatcher).not.toBeNull();
			expect(nativeOrder.at(-1)).not.toBe(originalWatcher);
		} finally {
			provider.dispose();
			vi.useRealTimers();
		}
	});
});
