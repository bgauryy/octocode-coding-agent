import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { WorkspaceGit } from "../../../db/src/api.ts";
import { canonicalPath } from "@octocodeai/octocode-common/canonical-path";
import { isUnderPath } from "@octocodeai/octocode-common/paths";
import { git as gitRun } from "./git-run.ts";
import { gitMarkerDir } from "./git-marker.ts";

interface RepoKey {
	/** The common Git directory, or the folder itself without a verified repository. */
	key: string;
	root: string;
	name: string;
}

interface Discovery {
	marker: string | undefined;
	revision: string;
	home: string;
	repo: RepoKey;
	git: WorkspaceGit | null | undefined;
	expiresAt: number;
	/** Git lookups in a row that failed for this start directory and marker: each failure doubles the wait. */
	failures: number;
}

const cache = new Map<string, Discovery>();
/** Most start directories remembered (worktrees, subagent folders); the oldest is discovered again when asked. */
const CACHE_MAX = 256;
/**
 * How long a failed Git lookup is remembered: 1 s, doubling per failure in a row, at most a minute. Callers sit on
 * synchronous paths (every session append, permission checks), so a Git that fails or runs into its 2 s timeout must
 * not run again on each of them. A changed marker (the checkout repaired or replaced) is looked up at once.
 */
const FAILED_LOOKUP_MS = 1000;
const FAILED_LOOKUP_MAX_MS = 60_000;

/** A linked checkout's pointer can be rewritten; a normal .git directory also changes mtime on ordinary commits. */
function revision(marker: string | undefined): string {
	if (!marker) return "";
	const info = fs.statSync(path.join(marker, ".git"), { bigint: true, throwIfNoEntry: false });
	return info ? `${info.dev}:${info.ino}:${info.birthtimeNs}:${info.isFile() ? info.ctimeNs : ""}` : "";
}

function spansHome(root: string, home: string): boolean {
	return path.dirname(root) === root || isUnderPath(home, root);
}

const PATH_FIELDS = ["--git-common-dir", "--absolute-git-dir", "--show-toplevel"];
/** A launcher or Git hook can export its own checkout; these reads address the directory the caller supplied. */
const LAUNCHER_GIT_ENV: NodeJS.ProcessEnv = {
	GIT_DIR: undefined,
	GIT_COMMON_DIR: undefined,
	GIT_WORK_TREE: undefined,
	GIT_INDEX_FILE: undefined,
};
const REV_PARSE = ["rev-parse", "--path-format=absolute"];

/**
 * The checkout's paths read from the `.git` entry itself, with no process: `[common dir, admin dir, top level]` as
 * `git rev-parse` reports them. A `.git` directory is its own admin and common dir; a `.git` file (linked worktree or
 * submodule) names the admin dir, whose `commondir` file names the shared one. Undefined when the entry is not a
 * readable repository (no `HEAD`, an unreadable pointer) or one the current user does not own, so Git decides: it
 * refuses such a checkout ("dubious ownership") unless `safe.directory` allows it, and this path never widens that.
 */
/** Whether `file` belongs to the current user. Always true where the platform has no uid (Windows). */
function ownedByCurrentUser(file: string): boolean {
	const uid = process.getuid?.();
	return uid === undefined || fs.statSync(file).uid === uid;
}

function checkoutPathsFromDisk(marker: string): string[] | undefined {
	try {
		const dotGit = path.join(marker, ".git");
		let admin = dotGit;
		if (fs.statSync(dotGit).isFile()) {
			const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, "utf8"))?.[1];
			if (!pointer) return undefined;
			admin = path.resolve(marker, pointer);
		}
		if (!fs.existsSync(path.join(admin, "HEAD"))) return undefined;
		let common = admin;
		try {
			common = path.resolve(admin, fs.readFileSync(path.join(admin, "commondir"), "utf8").trim());
		} catch {
			// No `commondir`: the admin directory is the common one.
		}
		if (![marker, dotGit, admin, common].every(ownedByCurrentUser)) return undefined;
		return [canonicalPath(common), canonicalPath(admin), canonicalPath(marker)];
	} catch {
		return undefined;
	}
}

/** The paths Git itself resolves, for a layout `checkoutPathsFromDisk` does not read. */
async function checkoutPathsAsync(cwd: string): Promise<string[]> {
	const query = (flags: string[]) => gitRun(cwd, [...REV_PARSE, ...flags], { timeoutMs: 2000, env: LAUNCHER_GIT_ENV });
	const paths = (await query(PATH_FIELDS)).split(/\r?\n/);
	return (
		paths.length === PATH_FIELDS.length ? paths : await Promise.all(PATH_FIELDS.map((field) => query([field])))
	).map((file) => canonicalPath(file));
}

/** The canonical home directory, resolved again only when `os.homedir()` names another folder. */
let homeSeen: { raw: string; canonical: string } | undefined;

function canonicalHome(): string {
	const raw = os.homedir();
	if (homeSeen?.raw !== raw) homeSeen = { raw, canonical: canonicalPath(raw) };
	return homeSeen.canonical;
}

/** The start directory, its Git marker and the cached discovery when it is still valid. */
function lookup(cwd: string): {
	start: string;
	marker: string | undefined;
	stamp: string;
	home: string;
	cached: Discovery | undefined;
	/** The cached discovery, when it is still valid. */
	hit: Discovery | undefined;
} {
	const home = canonicalHome();
	// A cwd stored as a canonical key skips the per-segment symlink resolution (a real folder does not turn into a link
	// in place); every lookup still walks up for the nearest `.git`, since a repository created above or inside a cached
	// folder changes the answer.
	const start = cache.has(cwd) ? cwd : canonicalPath(cwd);
	const marker = gitMarkerDir(start);
	const stamp = revision(marker);
	const cached = cache.get(start);
	const hit =
		cached !== undefined &&
		cached.marker === marker &&
		cached.revision === stamp &&
		cached.home === home &&
		cached.expiresAt > Date.now()
			? cached
			: undefined;
	return { start, marker, stamp, home, cached, hit };
}

/** Whether Git has to be asked: a marker that is a real checkout and not a home directory or filesystem root. */
const needsGit = (marker: string | undefined, home: string): marker is string =>
	marker !== undefined && !spansHome(marker, home);

type Looked = ReturnType<typeof lookup>;

/** Builds and caches the discovery from Git's `paths`, or `undefined` for a Git that failed. */
function record(found: Looked, paths: string[] | undefined): Discovery {
	const { start, marker, stamp, home, cached } = found;
	let root = marker ?? start;
	let key = root;
	let git: Discovery["git"] = null;
	if (needsGit(marker, home)) {
		try {
			if (!paths) throw new Error("Git failed");
			const [common = "", admin = "", top = ""] = paths;
			if (top !== marker) throw new Error("Git resolved a different checkout");
			root = top;
			key = common;
			git = { commonDir: common, linkedWorktree: common !== admin };
		} catch {
			// Keep existing catalog metadata through a temporarily unavailable or unreadable checkout.
			git = undefined;
		}
	}
	if (spansHome(root, home)) {
		root = start;
		key = start;
		git = null;
	}
	const failures =
		git === undefined ? (cached && cached.marker === marker && cached.revision === stamp ? cached.failures : 0) + 1 : 0;
	const result = {
		marker,
		revision: stamp,
		home,
		repo: { key, root, name: path.basename(root) },
		git,
		expiresAt:
			git === undefined
				? Date.now() + Math.min(FAILED_LOOKUP_MAX_MS, FAILED_LOOKUP_MS * 2 ** (failures - 1))
				: Infinity,
		failures,
	};
	cache.delete(start);
	cache.set(start, result);
	if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
	return result;
}

const pending = new Map<string, Promise<void>>();

/**
 * Resolves the checkout with an asynchronous Git, for a layout that is not read from disk, and caches an answer. A Git
 * that fails records nothing: the failure is already cached, with its backoff, by the synchronous lookup.
 */
function askGit(found: Looked): Promise<void> {
	let running = pending.get(found.start);
	if (!running) {
		running = checkoutPathsAsync(found.start).then(
			(paths) => void record(found, paths),
			() => undefined,
		);
		pending.set(found.start, running);
		void running.finally(() => pending.delete(found.start));
	}
	return running;
}

/**
 * Synchronous, and never runs a process: callers sit on paths that cannot await (session appends, permission checks).
 * A cached discovery answers at once; a cold directory is read from its `.git` entry. A layout only Git can read is
 * unknown (`git` undefined, its failure cached with a backoff) while Git is asked in the background, so a later call
 * finds the answer.
 */
function discover(cwd: string): Discovery {
	const found = lookup(cwd);
	if (found.hit) return found.hit;
	if (!needsGit(found.marker, found.home)) return record(found, undefined);
	const paths = checkoutPathsFromDisk(found.marker);
	const result = record(found, paths);
	if (!paths) void askGit(found);
	return result;
}

/**
 * Looks the checkout up and waits for Git when the layout needs it, so the synchronous `repoKey`, `workspaceGit` and
 * `workspaceRoot` that follow answer from the cache. Never rejects.
 */
export async function primeRepository(cwd: string): Promise<void> {
	const found = lookup(cwd);
	if (found.hit && found.hit.git !== undefined) return;
	if (!needsGit(found.marker, found.home)) {
		record(found, undefined);
		return;
	}
	const paths = checkoutPathsFromDisk(found.marker);
	if (paths) record(found, paths);
	else await askGit(found);
}

/** Git scope for collaboration and worktree operations. Independent of the durable workspace UUID. */
export const repoKey = (cwd: string): RepoKey => discover(cwd).repo;

/** No checkout is null; an existing marker that Git cannot resolve is unknown. Neither requires a repository ID. */
export const workspaceGit = (cwd: string): Discovery["git"] => discover(cwd).git;

/** Checkout permission boundary. A home directory, its ancestor or a filesystem root is never a blanket grant. */
export function workspaceRoot(cwd: string): string | undefined {
	const { repo, home } = discover(cwd);
	return spansHome(repo.root, home) ? undefined : repo.root;
}
