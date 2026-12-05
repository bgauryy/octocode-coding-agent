import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { getNativeFileLister } from "@octocodeai/octocode-common/native-file-lister";
import { hasControlCharacter } from "@octocodeai/octocode-common/terminal-width";
import { type FdListEntry, isExcludedPath, normalizeExcludedDirs, streamFdEntries } from "./fd.ts";
import { buildGitIndex } from "./git-index.ts";

/** One file or directory below the indexed directory. `path` is `/`-separated with no trailing slash. */
export type IndexedPath = FdListEntry;

export interface FileIndexOptions {
	excludeDirs?: readonly string[];
}

export interface FileIndexStatus {
	/** `none`: never requested; `building`: first build running; `ready`: entries available (a refresh may run). */
	state: "none" | "building" | "ready";
	/** Entries seen so far while building, else the size of the current index. */
	count: number;
	/** True when the walk stopped at the entry cap. */
	truncated: boolean;
	/** How the current index was produced. */
	source: "fd" | "git" | "walk" | null;
}

export const FILE_INDEX_CAP = 200_000;
export const FILE_INDEX_REFRESH_MS = 10_000;
/** A query miss rebuilds an index only when it is at least this old, so repeated unmatched keystrokes do not re-walk. */
export const FILE_INDEX_MISS_REFRESH_MS = 15_000;
const WALK_MAX_DEPTH = 6;
const WALK_MAX_ENTRIES = 20_000;
const WALK_SKIPPED_DIRECTORIES = new Set([".git", "node_modules"]);

interface BuiltIndex {
	entries: IndexedPath[];
	truncated: boolean;
	source: "fd" | "git" | "walk";
	/** The fd the build was given: a fallback index is rebuilt for a newly available fd, not again for the one that failed. */
	triedFd?: string | null;
	excludeKey: string;
}

interface CacheSlot {
	built: BuiltIndex | null;
	builtAt: number;
	building: Promise<BuiltIndex> | null;
	buildingExcludeKey: string;
	progress: number;
}

const slots = new Map<string, CacheSlot>();
const MAX_CACHED_DIRECTORIES = 8;

function excludeCacheKey(excludeDirs?: readonly string[]): string {
	return normalizeExcludedDirs(excludeDirs).sort().join("\0");
}

function trimSlots(): void {
	for (const [cwd, slot] of slots) {
		if (slots.size <= MAX_CACHED_DIRECTORIES) break;
		// In-flight requests share their build until it settles.
		if (!slot.building) slots.delete(cwd);
	}
}

function keepPath(path: string): boolean {
	return path !== "" && !hasControlCharacter(path);
}

async function buildWithFd(
	cwd: string,
	fdPath: string,
	slot: CacheSlot,
	excludeDirs?: readonly string[],
): Promise<Omit<BuiltIndex, "excludeKey"> | null> {
	const entries: IndexedPath[] = [];
	const result = await streamFdEntries(
		cwd,
		fdPath,
		FILE_INDEX_CAP,
		AbortSignal.timeout(5000),
		(batch) => {
			for (const entry of batch) entries.push(entry);
			slot.progress = entries.length;
		},
		excludeDirs,
	);
	return result.ok ? { entries, truncated: result.truncated, source: "fd" } : null;
}

export async function walkBoundedDirectory(
	cwd: string,
	options: {
		maxDepth?: number;
		maxEntries?: number;
		excludeDirs?: readonly string[];
		signal?: AbortSignal;
		onProgress?: (count: number) => void;
	} = {},
): Promise<{ entries: IndexedPath[]; truncated: boolean }> {
	const maxDepth = options.maxDepth ?? WALK_MAX_DEPTH;
	const maxEntries = options.maxEntries ?? WALK_MAX_ENTRIES;
	const excludedDirs = normalizeExcludedDirs(options.excludeDirs);
	const entries: IndexedPath[] = [];
	let truncated = false;
	let level: string[] = [""];
	for (let depth = 0; depth < maxDepth && level.length > 0 && !truncated; depth++) {
		if (options.signal?.aborted) break;
		const next: string[] = [];
		for (const directory of level) {
			if (options.signal?.aborted) break;
			let children;
			try {
				children = await readdir(join(cwd, directory), { withFileTypes: true });
			} catch {
				// An unreadable directory is skipped; the rest of the tree still lists.
				continue;
			}
			for (const child of children) {
				const path = directory ? `${directory}/${child.name}` : child.name;
				const isDirectory = child.isDirectory();
				if (isDirectory && WALK_SKIPPED_DIRECTORIES.has(child.name)) continue;
				if (isExcludedPath(path, excludedDirs)) continue;
				if (!keepPath(path)) continue;
				if (entries.length >= maxEntries) {
					truncated = true;
					break;
				}
				entries.push({ path, isDirectory });
				if (isDirectory) next.push(path);
			}
			if (truncated) break;
		}
		options.onProgress?.(entries.length);
		level = next;
	}
	return { entries, truncated };
}

async function buildWithWalk(
	cwd: string,
	slot: CacheSlot,
	excludeDirs?: readonly string[],
): Promise<Omit<BuiltIndex, "excludeKey">> {
	const { entries, truncated } = await walkBoundedDirectory(cwd, {
		excludeDirs,
		onProgress: (count) => {
			slot.progress = count;
		},
	});
	return { entries, truncated, source: "walk" };
}

async function buildWithNative(
	lister: NonNullable<ReturnType<typeof getNativeFileLister>>,
	cwd: string,
	slot: CacheSlot,
	excludeDirs?: readonly string[],
): Promise<Omit<BuiltIndex, "excludeKey"> | null> {
	try {
		const listed = await lister(cwd, FILE_INDEX_CAP);
		if (!listed) return null;
		const excludedDirs = normalizeExcludedDirs(excludeDirs);
		const entries: IndexedPath[] = [];
		for (const raw of listed) {
			const isDirectory = raw.endsWith("/");
			const path = isDirectory ? raw.slice(0, -1) : raw;
			if (!keepPath(path) || isExcludedPath(path, excludedDirs)) continue;
			entries.push({ path, isDirectory });
		}
		slot.progress = entries.length;
		return { entries, truncated: listed.length >= FILE_INDEX_CAP, source: "fd" };
	} catch {
		return null;
	}
}

async function build(
	cwd: string,
	fdPath: string | null,
	slot: CacheSlot,
	excludeDirs?: readonly string[],
): Promise<BuiltIndex> {
	slot.progress = 0;
	const fromFd = fdPath ? await buildWithFd(cwd, fdPath, slot, excludeDirs) : null;
	const lister = !fromFd ? getNativeFileLister() : undefined;
	const fromNative = lister ? await buildWithNative(lister, cwd, slot, excludeDirs) : null;
	const built =
		fromFd ??
		fromNative ??
		(await buildGitIndex(
			cwd,
			FILE_INDEX_CAP,
			(count) => {
				slot.progress = count;
			},
			excludeDirs,
		)) ??
		(await buildWithWalk(cwd, slot, excludeDirs));
	return { ...built, excludeKey: excludeCacheKey(excludeDirs) };
}

function startBuild(
	cwd: string,
	fdPath: string | null,
	slot: CacheSlot,
	excludeDirs?: readonly string[],
): Promise<BuiltIndex> {
	const key = excludeCacheKey(excludeDirs);
	const running = build(cwd, fdPath, slot, excludeDirs).then(
		(built) => {
			built.triedFd = fdPath;
			slot.built = built;
			slot.builtAt = Date.now();
			slot.building = null;
			slot.buildingExcludeKey = "";
			trimSlots();
			return built;
		},
		(error: unknown) => {
			slot.building = null;
			slot.buildingExcludeKey = "";
			trimSlots();
			throw error;
		},
	);
	slot.building = running;
	slot.buildingExcludeKey = key;
	return running;
}

/**
 * Entries below `cwd`, indexed lazily and cached per directory. The first call waits for the build;
 * a later call returns the cached index at once and, when it is older than `FILE_INDEX_REFRESH_MS`,
 * starts a background rebuild (the old index stays in use until the new one lands).
 * Source: `fdPath` when given and working, else `git ls-files -co --exclude-standard` plus derived
 * directories, else a bounded `readdir` walk.
 */
export async function getFileIndex(
	cwd: string,
	fdPath: string | null,
	options?: FileIndexOptions,
): Promise<readonly IndexedPath[]> {
	const excludeDirs = options?.excludeDirs;
	const wantedKey = excludeCacheKey(excludeDirs);
	let slot = slots.get(cwd);
	if (!slot) {
		slot = { built: null, builtAt: 0, building: null, buildingExcludeKey: "", progress: 0 };
		slots.set(cwd, slot);
	} else {
		slots.delete(cwd);
		slots.set(cwd, slot);
	}

	if (slot.built && slot.built.excludeKey !== wantedKey) {
		const rebuilt =
			slot.building && slot.buildingExcludeKey === wantedKey
				? slot.building
				: startBuild(cwd, fdPath, slot, excludeDirs);
		return (await rebuilt).entries;
	}

	const stale =
		slot.built !== null &&
		(Date.now() - slot.builtAt > FILE_INDEX_REFRESH_MS ||
			(fdPath !== null && slot.built.source !== "fd" && slot.built.triedFd !== fdPath));
	if (slot.built && stale && !slot.building) {
		// The refresh is fire-and-forget; a failed one keeps the old index and the next @ retries.
		startBuild(cwd, fdPath, slot, excludeDirs).catch(() => {});
	}
	if (slot.built) return slot.built.entries;

	const pending =
		slot.building && slot.buildingExcludeKey === wantedKey ? slot.building : startBuild(cwd, fdPath, slot, excludeDirs);
	return (await pending).entries;
}

/**
 * Rebuilds the index for `cwd` now and resolves when it lands; joins a running rebuild.
 * For a caller whose query found nothing in the cached index. Null when `cwd` was never indexed or the index is
 * younger than `FILE_INDEX_MISS_REFRESH_MS`.
 */
export function refreshFileIndexNow(
	cwd: string,
	fdPath: string | null,
	options?: FileIndexOptions,
): Promise<unknown> | null {
	const slot = slots.get(cwd);
	if (!slot?.built) return null;
	if (!slot.building && Date.now() - slot.builtAt < FILE_INDEX_MISS_REFRESH_MS) return null;
	return (slot.building ?? startBuild(cwd, fdPath, slot, options?.excludeDirs)).catch(() => {});
}

/** Progress of the index for `cwd`, for an "Indexing… N files" row. */
export function getFileIndexStatus(cwd: string): FileIndexStatus {
	const slot = slots.get(cwd);
	if (!slot) return { state: "none", count: 0, truncated: false, source: null };
	if (!slot.built) return { state: "building", count: slot.progress, truncated: false, source: null };
	return {
		state: "ready",
		count: slot.built.entries.length,
		truncated: slot.built.truncated,
		source: slot.built.source,
	};
}

/** Drop every cached index (tests, or after the working directory changed on disk). */
export function resetFileIndexCache(): void {
	slots.clear();
}
