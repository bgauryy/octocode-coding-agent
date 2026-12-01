import { type ExecFileException, execFile, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { gitMarkerDir } from "../../utils/git-marker.ts";

export type GitPaths = {
	repoDir: string;
	commonGitDir: string;
	headPath: string;
};

/**
 * Find git metadata paths by walking up from cwd.
 * Handles both regular git repos (.git is a directory) and worktrees (.git is a file).
 */
export function findGitPaths(cwd: string): GitPaths | null {
	const dir = gitMarkerDir(cwd);
	if (dir === undefined) return null;
	const gitPath = join(dir, ".git");
	try {
		const stat = statSync(gitPath);
		if (stat.isFile()) {
			const content = readFileSync(gitPath, "utf8").trim();
			if (content.startsWith("gitdir: ")) {
				const gitDir = resolve(dir, content.slice(8).trim());
				const headPath = join(gitDir, "HEAD");
				if (!existsSync(headPath)) return null;
				const commonDirPath = join(gitDir, "commondir");
				const commonGitDir = existsSync(commonDirPath)
					? resolve(gitDir, readFileSync(commonDirPath, "utf8").trim())
					: gitDir;
				return { repoDir: dir, commonGitDir, headPath };
			}
		} else if (stat.isDirectory()) {
			const headPath = join(gitPath, "HEAD");
			if (!existsSync(headPath)) return null;
			return { repoDir: dir, commonGitDir: gitPath, headPath };
		}
	} catch {
		return null;
	}
	// A `.git` that is neither a gitdir pointer nor a directory is not a repository.
	return null;
}

/**
 * In its own session, without the terminal: a footer query must never join the terminal's foreground process group
 * (Ctrl+C, Ctrl+Z) or open `/dev/tty` (a credential or pager prompt). Windows has no sessions and would open a console.
 */
const OFF_TERMINAL = { detached: process.platform !== "win32", windowsHide: true } as const;
const GIT_SYNC_TIMEOUT_MS = 500;
const GIT_ASYNC_TIMEOUT_MS = 2_000;
const reftableBranchCache = new Map<string, { signature: string; branch: string | null }>();
const inFlightBranch = new Map<string, Promise<string | null>>();

/** Ask git for the current branch. Returns null on detached HEAD or if git is unavailable. */
export function resolveBranchWithGitSync(repoDir: string): string | null {
	const signature = readGitStateSignature(findGitPaths(repoDir));
	if (signature !== null) {
		const cached = reftableBranchCache.get(repoDir);
		if (cached?.signature === signature) return cached.branch;
	}
	const result = spawnSync("git", ["--no-optional-locks", "symbolic-ref", "--quiet", "--short", "HEAD"], {
		cwd: repoDir,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
		// The footer asks while rendering: a hung git (network filesystem, fsmonitor) must not freeze the terminal.
		timeout: GIT_SYNC_TIMEOUT_MS,
		killSignal: "SIGKILL",
		...OFF_TERMINAL,
	});
	const branch = result.status === 0 ? result.stdout.trim() || null : null;
	if (!result.error && signature !== null) reftableBranchCache.set(repoDir, { signature, branch });
	return branch;
}

/** Ask git for the current branch asynchronously. Returns null on detached HEAD or if git is unavailable. */
export function resolveBranchWithGitAsync(repoDir: string): Promise<string | null> {
	const existing = inFlightBranch.get(repoDir);
	if (existing) return existing;
	const signature = readGitStateSignature(findGitPaths(repoDir));
	const pending = new Promise<string | null>((resolvePromise) => {
		execFile(
			"git",
			["--no-optional-locks", "symbolic-ref", "--quiet", "--short", "HEAD"],
			{
				cwd: repoDir,
				encoding: "utf8",
				timeout: GIT_ASYNC_TIMEOUT_MS,
				killSignal: "SIGKILL",
				...OFF_TERMINAL,
			},
			(error: ExecFileException | null, stdout: string) => {
				if (error) {
					if (typeof error.code === "number" && signature !== null)
						reftableBranchCache.set(repoDir, { signature, branch: null });
					resolvePromise(null);
					return;
				}
				const branch = stdout.trim() || null;
				if (signature !== null) reftableBranchCache.set(repoDir, { signature, branch });
				resolvePromise(branch);
			},
		);
	}).finally(() => {
		inFlightBranch.delete(repoDir);
	});
	inFlightBranch.set(repoDir, pending);
	return pending;
}

function isWslEnvironment(): boolean {
	return process.platform === "linux" && !!(process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP);
}

function isWindowsMountedRepoPath(repoDir: string): boolean {
	return /^\/mnt\/[a-z](?:\/|$)/i.test(repoDir);
}

export function shouldPollGitHead(repoDir: string): boolean {
	return isWslEnvironment() && isWindowsMountedRepoPath(repoDir);
}

/** Fingerprint of the files that decide the current branch, or null when they cannot be read. */
export function readGitStateSignature(gitPaths: GitPaths | null | undefined): string | null {
	if (!gitPaths) return null;
	try {
		const parts = [readFileSync(gitPaths.headPath, "utf8")];
		const reftableDir = join(gitPaths.commonGitDir, "reftable");
		if (existsSync(reftableDir)) {
			parts.push(readdirSync(reftableDir).sort().join("\n"));
			const tablesListPath = join(reftableDir, "tables.list");
			parts.push(existsSync(tablesListPath) ? readFileSync(tablesListPath, "utf8") : "");
		}
		return parts.join("\0");
	} catch {
		return null;
	}
}
