import { renderPrompt } from "../prompt-template.ts";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync, type Stats } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import { cliStyle } from "../../utils/cli-style.ts";
import { canonicalizePath, resolvePath } from "@octocodeai/octocode-common/paths";
import { cutText, stripBom } from "@octocodeai/octocode-common/text";
import { CONTEXT_FILE_CANDIDATES } from "../discovery/sources.ts";
import type { Toggles } from "../extensibility/toggles.ts";
import { configDiscovery, discoveryInput } from "../discovery/service.ts";
import type { ConfigKind } from "../discovery/types.ts";
import { findGitPaths } from "../footer-data-provider.ts";
import { gitMarkerDir } from "../../utils/git-marker.ts";
import type { SettingsManager } from "../settings-manager.ts";
import type { ResourceRoots } from "./source-info.ts";

export function resolvePromptInput(input: string | undefined, description: string): string | undefined {
	if (!input) {
		return undefined;
	}

	if (existsSync(input)) {
		try {
			return stripBom(readFileSync(input, "utf-8"));
		} catch (error) {
			process.stderr.write(
				`${cliStyle.warn(`Warning: Could not read ${description} file ${input}: ${String(error)}`)}\n`,
			);
			return input;
		}
	}

	return input;
}

/**
 * Each project context file enters every request whole, so an oversized or hostile one is cut here. There is no total
 * cap across files: dropping an ancestor's file would silently remove instructions the user relies on, so the total is
 * reported by `contextFilesBudgetWarning` and held by the prompt-size ceilings instead.
 */
const CONTEXT_FILE_MAX_BYTES = 64 * 1024;

/** Read only the useful prefix, allowing for a UTF-8 BOM and one byte past the limit.
 * The extra byte lets an exact fit stay unmarked. Never decode an incomplete tail as part of the body. */
function readPrefix(path: string, size: number, limit: number): string {
	const capacity = Math.min(size, limit + 4);
	const buffer = Buffer.allocUnsafe(capacity);
	const fd = openSync(path, "r");
	try {
		let length = 0;
		while (length < capacity) {
			const count = readSync(fd, buffer, length, capacity - length, length);
			if (!count) break;
			length += count;
		}
		return stripBom(buffer.toString("utf8", 0, length));
	} finally {
		closeSync(fd);
	}
}

/** The cap includes the notice, so a cut file still fits in the nested instructions budget. */
function capContextFile(path: string, content: string): string {
	if (Buffer.byteLength(content) <= CONTEXT_FILE_MAX_BYTES) return content;
	const notice = `\n\n${renderPrompt("notices/context-file-cut.md", { path })}`;
	return cutText(content, CONTEXT_FILE_MAX_BYTES - Buffer.byteLength(notice)) + notice;
}

/** Include change time so an in-place rewrite that preserves size and mtime invalidates the cached text. */
const CONTEXT_FILE_CACHE_MAX = 256;
const contextFileCache = new Map<string, { stamp: string; content: string }>();

function readContextFile(filePath: string, stat: Stats): string {
	const stamp = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`;
	const cached = contextFileCache.get(filePath);
	if (cached?.stamp === stamp) return cached.content;
	const content = capContextFile(filePath, readPrefix(filePath, stat.size, CONTEXT_FILE_MAX_BYTES));
	if (!cached && contextFileCache.size >= CONTEXT_FILE_CACHE_MAX)
		contextFileCache.delete(contextFileCache.keys().next().value!);
	contextFileCache.set(filePath, { stamp, content });
	return content;
}

function loadContextFileFromDir(dir: string): { path: string; content: string } | null {
	for (const filename of CONTEXT_FILE_CANDIDATES) {
		const filePath = join(dir, filename);
		try {
			const stat = statSync(filePath, { throwIfNoEntry: false });
			if (stat?.isFile()) return { path: filePath, content: readContextFile(filePath, stat) };
		} catch (error) {
			process.stderr.write(`${cliStyle.warn(`Warning: Could not read ${filePath}: ${String(error)}`)}\n`);
		}
	}
	return null;
}

/** A linked worktree inside its own main repository: both roots, canonicalized. */
function nestedWorktree(cwd: string): { worktreeRoot: string; mainRepoRoot: string } | undefined {
	const gitPaths = findGitPaths(cwd);
	if (!gitPaths) return undefined;
	const commonGitDir = canonicalizePath(gitPaths.commonGitDir);
	const worktreeRoot = canonicalizePath(gitPaths.repoDir);
	const mainRepoRoot = dirname(commonGitDir);
	// False for an ordinary repo, where the two are the same dir, and for a sibling
	// worktree (`git worktree add ../feat`), whose main repo is not an ancestor.
	if (!worktreeRoot.startsWith(`${mainRepoRoot}${sep}`)) return undefined;
	// dirname of the common git dir is the main worktree root only when that dir is
	// itself checked out from the same repo. In a bare layout (`proj/.bare` +
	// `proj/main`) it is just the directory holding `.bare`, which tracks nothing; a
	// submodule's gitdir has no `commondir`, so it lands under `.git/modules`.
	if (canonicalizePath(join(mainRepoRoot, ".git")) !== commonGitDir) return undefined;
	return { worktreeRoot, mainRepoRoot };
}

/**
 * Whether the project walk ends at `dir`: it is the repository root of `cwd` (the nearest folder with a `.git`, or the
 * main repository's root for a linked worktree checked out inside it, which shares that scope) and a parent repository
 * lies above it. That repository is another project, so its instructions never load here; plain folders above a
 * repository still do.
 */
function parentRepositoryTest(cwd: string, mainRepoRoot?: string): (dir: string) => boolean {
	const root = gitMarkerDir(cwd);
	const isRoot = (dir: string) => (mainRepoRoot ? canonicalizePath(dir) === mainRepoRoot : dir === root);
	return (dir) => isRoot(dir) && dirname(dir) !== dir && gitMarkerDir(dirname(dir)) !== undefined;
}

/**
 * Project instructions load from `cwd` upward, but never past its repository root (nearest `.git`) into a parent
 * repository, such as the superproject of a submodule or a repository holding this one in a subfolder. `contextRoot` is
 * the folder a trust grant is on (`FolderTrustView.root`): nothing above it is read either. Otherwise (or when the grant
 * is not an ancestor of `cwd`) the walk reaches the filesystem root.
 */
export function loadProjectContextFiles(options: {
	cwd: string;
	agentDir: string;
	contextRoot?: string;
	/** With these, a trusted workspace also gets Claude Code's auto memory when `harness:claude:memory` is on. */
	projectTrusted?: boolean;
	toggles?: Toggles;
	/** The user home and environment discovery reads; default: the process's. */
	home?: string;
	env?: NodeJS.ProcessEnv;
}): Array<{ path: string; content: string }> {
	const resolvedCwd = resolvePath(options.cwd);
	const resolvedRoot = options.contextRoot === undefined ? undefined : resolvePath(options.contextRoot);
	const boundary =
		resolvedRoot !== undefined && (resolvedCwd === resolvedRoot || resolvedCwd.startsWith(`${resolvedRoot}${sep}`))
			? resolvedRoot
			: undefined;
	const resolvedAgentDir = resolvePath(options.agentDir);

	const contextFiles: Array<{ path: string; content: string }> = [];
	const seenPaths = new Set<string>();

	// The global file: Octocode's, else Pi's (`~/.pi/agent`), as discovery ranks them.
	const globalFile = configDiscovery
		.discover(
			"context",
			discoveryInput({
				cwd: resolvedCwd,
				agentDir: resolvedAgentDir,
				projectTrusted: false,
				...(options.toggles ? { toggles: options.toggles } : {}),
			}),
		)
		.find((item) => item.loaded);
	const globalContext = globalFile ? loadContextFileFromDir(dirname(globalFile.provenance.path)) : null;
	if (globalContext) {
		contextFiles.push(globalContext);
		seenPaths.add(globalContext.path);
	}

	const ancestorContextFiles: Array<{ path: string; content: string }> = [];

	const nested = nestedWorktree(resolvedCwd);
	const belowParentRepository = parentRepositoryTest(resolvedCwd, nested?.mainRepoRoot);
	let worktreeFile: string | undefined;
	let currentDir = resolvedCwd;

	while (true) {
		const contextFile = loadContextFileFromDir(currentDir);
		// Only a worktree file encountered inside the grant can shadow the same
		// name in the main checkout. Compare directories so symlinks still work.
		const dir = nested && contextFile ? canonicalizePath(currentDir) : undefined;
		if (nested && contextFile && dir === nested.worktreeRoot) worktreeFile = basename(contextFile.path);
		const isShadowed =
			nested && contextFile && dir === nested.mainRepoRoot && worktreeFile === basename(contextFile.path);
		if (contextFile && !isShadowed && !seenPaths.has(contextFile.path)) {
			ancestorContextFiles.unshift(contextFile);
			seenPaths.add(contextFile.path);
		}

		if (currentDir === boundary || belowParentRepository(currentDir)) break;
		const parentDir = dirname(currentDir);
		if (parentDir === currentDir) break;
		currentDir = parentDir;
	}

	contextFiles.push(...ancestorContextFiles);

	const memory = configDiscovery
		.discover(
			"memory",
			discoveryInput({
				cwd: resolvedCwd,
				agentDir: resolvedAgentDir,
				projectTrusted: options.projectTrusted ?? false,
				contextRoot: boundary,
				toggles: options.toggles,
				home: options.home,
				env: options.env,
			}),
		)
		.find((item) => item.loaded);
	if (memory) contextFiles.push(claudeMemoryEntry(memory.provenance.path));

	return contextFiles;
}

/** Folders holding third-party or version-control files: their instruction files are not the user's project context. */
const NESTED_CONTEXT_SKIPPED_DIRS = new Set(["node_modules", "vendor", ".git"]);

/**
 * The instruction files of the folders between `file` and `cwd`, below `cwd` only (cwd and its ancestors are already
 * project context), outermost first, one per folder by the same candidates and 64 KB cap. Empty for a file outside cwd
 * or under a dependency or version-control folder (`NESTED_CONTEXT_SKIPPED_DIRS`).
 */
export function nestedContextFiles(file: string, cwd: string): Array<{ path: string; content: string }> {
	const root = canonicalizePath(resolvePath(cwd));
	const start = dirname(canonicalizePath(resolvePath(file)));
	if (!start.startsWith(`${root}${sep}`)) return [];
	if (
		start
			.slice(root.length + 1)
			.split(sep)
			.some((part) => NESTED_CONTEXT_SKIPPED_DIRS.has(part))
	)
		return [];
	const found: Array<{ path: string; content: string }> = [];
	for (let dir = start; dir.startsWith(`${root}${sep}`); dir = dirname(dir)) {
		const contextFile = loadContextFileFromDir(dir);
		if (contextFile) found.unshift(contextFile);
	}
	return found;
}

/** Claude Code reads the first 200 lines or 25 KB of `MEMORY.md` at start; the same here. */
const MEMORY_MAX_LINES = 200;
const MEMORY_MAX_BYTES = 25 * 1024;

/** Claude Code's notes for this project, labeled as such: read-only, and below AGENTS.md and Octocode's memories. */
function claudeMemoryEntry(path: string): { path: string; content: string } {
	const size = statSync(path).size;
	const prefix = readPrefix(path, size, MEMORY_MAX_BYTES);
	const body = cutText(prefix.split("\n", MEMORY_MAX_LINES).join("\n"), MEMORY_MAX_BYTES);
	// The header says when lines were left out, and where they are: a silent cut reads as the whole file.
	const header = renderPrompt("notices/claude-memory.md", {
		path,
		dir: dirname(path),
		cut: size > MEMORY_MAX_BYTES + 4 || body.trimEnd().length < prefix.trimEnd().length,
		lines: MEMORY_MAX_LINES,
		kb: MEMORY_MAX_BYTES / 1024,
	}).trimEnd();
	return { path, content: `${header}\n\n${body}` };
}

/** The highest-ranked `SYSTEM.md` or `APPEND_SYSTEM.md`: Octocode's project then global file, then Pi's. */
function discoverPromptFile(
	kind: Extract<ConfigKind, "systemPrompt" | "appendSystemPrompt">,
	roots: ResourceRoots,
	settingsManager: SettingsManager,
): string | undefined {
	const input = discoveryInput({
		cwd: roots.cwd,
		agentDir: roots.agentDir,
		projectTrusted: settingsManager.isProjectTrusted(),
		toggles: settingsManager.getToggles(),
	});
	return configDiscovery.discover(kind, input).find((item) => item.loaded)?.provenance.path;
}

export function discoverSystemPromptFile(roots: ResourceRoots, settingsManager: SettingsManager): string | undefined {
	return discoverPromptFile("systemPrompt", roots, settingsManager);
}

export function discoverAppendSystemPromptFile(
	roots: ResourceRoots,
	settingsManager: SettingsManager,
): string | undefined {
	return discoverPromptFile("appendSystemPrompt", roots, settingsManager);
}
