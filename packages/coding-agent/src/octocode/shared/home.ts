import { globalPaths } from "../../storage/state-paths.ts";
export { agentDbPath, globalPaths, HOME_NAMES } from "../../storage/state-paths.ts";
export {
	currentSessionId,
	currentSessionWorkspace,
	PID_SESSION_PREFIX,
	sessionDir,
	sessionDirName,
	sessionFolder,
	sessionFolderNames,
	sessionOutputDir,
	sessionsRoot,
	sessionTempRoot,
	setCurrentSession,
} from "../../storage/runtime-paths.ts";
import { privateDir } from "@octocodeai/octocode-common/file-mode";
import { USAGE_FILE_NAME } from "@octocodeai/octocode-common/usage-counts";
import { homeTilde } from "@octocodeai/octocode-common/home-tilde";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { claudeConfigDir } from "../../utils/host-config.ts";
import { getAgentDir, getContextOptimizationDir, getOctocodeHome } from "../../config.ts";
import { expandPath, resolveReadPath, resolveToCwd } from "../../core/tools/path-utils.ts";
import { sha256 } from "@octocodeai/octocode-common/atomic-file";
import { isWithin } from "@octocodeai/octocode-common/paths";
import { repoKey, workspaceRoot } from "../../utils/git-repository.ts";
import { AGENT_DIR, AGENT_FOLDERS, OCTOCODE_DIR } from "../../storage/agent-layout.ts";
import { ensureWorkspaceStateDir, workspaceStateDir } from "../../storage/workspace.ts";

export { privateDir };

/** The tool and skill usage file (`octocode context list` reads it), under the agent directory. */
export const usageFilePath = (): string => path.join(getAgentDir(), USAGE_FILE_NAME);

export { OCTOCODE_DIR };

/** `<root>/.octocode`, the project configuration folder, for a repository root already resolved by the caller. Nothing is created. */
export const workspaceOctocodeDir = (root: string): string => path.join(root, OCTOCODE_DIR);

/** `<root>/.octocode/agent`, where Octocode writes everything it saves in the workspace. Nothing is created. */
export const workspaceAgentDir = (root: string): string => path.join(root, AGENT_DIR);

/**
 * A folder under the Octocode home for files a tool writes at runtime (logs, spilled output, browser profiles), so
 * nothing the agent produces lands in the shared temp directory. Created on first use.
 */
export function outputDir(name: string, env: NodeJS.ProcessEnv = process.env): string {
	return privateDir(path.join(getOctocodeHome(env), name));
}

/** Resolve tracked and reserved files with the same rules as the native file tools. */
export function resolveToolPath(cwd: string, raw: string): string {
	return resolveToCwd(raw, cwd);
}

/**
 * Like `resolveToolPath`, but a relative path is joined to `cwd` without collapsing its `..` segments, so a later
 * `canonicalPath` follows a symlink before the `..` that comes after it, as the shell does.
 */
export function reservationPath(cwd: string, raw: string): string {
	const expanded = expandPath(raw);
	return path.isAbsolute(expanded) ? expanded : `${cwd}${path.sep}${expanded}`;
}

/** Paths of a `read` tool call, from a transcript of another host or an SDK caller's own `read` tool; native MCP reads carry verified metadata from shared/local-reads. */
export function readPaths(toolName: string, input: Record<string, unknown>, cwd: string): string[] {
	return toolName === "read" && typeof input.path === "string" ? [resolveReadPath(input.path, cwd)] : [];
}

/** Private, Git-ignored scratch for artifacts handed between agents. */
export function workspaceScratchDir(workspace: string, name: string): string {
	return ensureWorkspaceStateDir(workspace, path.join(AGENT_FOLDERS.temp, name));
}

/** The agents-communication package's database (its default; the package takes no environment override). Nothing is created. */
export function peerDbPath(env: NodeJS.ProcessEnv = process.env): string {
	return path.join(globalPaths(env).peerCommunication, "communication.sqlite");
}

/**
 * Where the package lists the non-default databases its live processes use (`--database <file>`): one `<pid>.json` per
 * process, in the format `PeerRegistry` (`src/team/peer-registry.ts`) reads. Nothing is created.
 */
export function peerRegistryDir(env: NodeJS.ProcessEnv = process.env): string {
	return path.join(globalPaths(env).peerCommunication, "active-databases");
}

interface WorkspacePaths {
	/** The project configuration root. Runtime paths follow the nearest workspace declaration. */
	root: string;
	/** `<root>/.octocode`: configuration the user writes. */
	dir: string;
	/** `<root>/.octocode/agent`: everything Octocode writes. */
	agent: string;
	skills: string;
	agents: string;
	hooks: string;
	/** Session-keyed runtime scratch and agent hand-offs (see `workspaceScratchDir`), the workspace's `agent/temp`. */
	temp: string;
	/** Throwaways agents write by name, the workspace's `agent/tmp`; retention expires them. */
	tmp: string;
}

export interface ContextOptimizationDirs {
	/** User-level skills and MCP servers, shared by every project. */
	user: string;
	/** Skills inside the repository of `cwd` and servers its `.octocode/mcp.json` defines; absent outside a repository. */
	project?: { dir: string; root: string };
}

/**
 * Where optimized skill descriptions and MCP files live, by the scope of what they describe. Both are in the agent
 * directory, never in the repository: a project's folder is `projects/<name>-<hash>`, keyed by `repoKey(cwd).key`, so
 * worktrees of one repository share it and two repositories with a same-named skill or server do not overwrite each
 * other. Nothing is created.
 */
export function contextOptimizationDirs(cwd: string | undefined, agentDir = getAgentDir()): ContextOptimizationDirs {
	const user = getContextOptimizationDir(agentDir);
	const root = cwd === undefined ? undefined : workspaceRoot(cwd);
	if (cwd === undefined || root === undefined) return { user };
	const { key, name } = repoKey(cwd);
	const slug = name.replace(/[^\w.-]/g, "_").slice(0, 40) || "project";
	return { user, project: { dir: path.join(user, "projects", `${slug}-${sha256(key).slice(0, 12)}`), root } };
}

/** Whether `file` (symlinks resolved) belongs to the project of `dirs`, so its optimized text is stored there. */
export function inContextProject(dirs: ContextOptimizationDirs, file: string): boolean {
	if (!dirs.project) return false;
	let real = file;
	try {
		real = fs.realpathSync(file);
	} catch {
		// A missing file keeps its own path.
	}
	return isWithin(real, dirs.project.root);
}

/** Project configuration paths and workspace runtime paths for `cwd`. Nothing is created. */
export function workspacePaths(cwd: string): WorkspacePaths {
	const { root } = repoKey(cwd);
	const dir = path.join(root, OCTOCODE_DIR);
	return {
		root,
		dir,
		agent: path.join(root, AGENT_DIR),
		skills: path.join(dir, "skills"),
		agents: path.join(dir, "agents"),
		hooks: path.join(dir, "hooks.json"),
		get temp() {
			return workspaceStateDir(cwd, AGENT_FOLDERS.temp);
		},
		get tmp() {
			return workspaceStateDir(cwd, AGENT_FOLDERS.tmp);
		},
	};
}

/** `<workspace root>/.octocode/agent/tmp`: agent throwaways that retention expires. Other `agent/<topic>/` folders hold durable output. */
export function agentTmpDir(root: string): string {
	return path.join(workspaceAgentDir(root), AGENT_FOLDERS.tmp);
}

/** Trust-gated project subagent profile directories, least specific first. */
export function projectAgentDirs(cwd: string): string[] {
	return [workspacePaths(cwd).agents];
}

/**
 * One line per config file for a status report: `✓` when it exists, `·` when not; files missing from `userFiles` are
 * project files.
 */
export function configFileLines(files: string[], userFiles: string[], home = os.homedir()): string[] {
	const user = new Set(userFiles);
	return [...new Set(files)].map((file) => {
		const note = user.has(file) ? "" : " (project)";
		return `  ${fs.existsSync(file) ? "✓" : "·"} ${homeTilde(file, home)}${note}`;
	});
}

/** Claude source settings share the hook compatibility discovery and the folder trust boundary. */
export function claudeSettingsSources(
	cwd: string,
	trusted: boolean,
	home = os.homedir(),
): { path: string; anchor: string }[] {
	const user = claudeConfigDir(home);
	// One checkout lookup for both project files.
	const root = trusted ? repoKey(cwd).root : undefined;
	return [
		{ path: path.join(user, "settings.json"), anchor: user },
		...(root !== undefined
			? ["settings.json", "settings.local.json"].map((name) => ({
					path: path.join(root, ".claude", name),
					anchor: cwd,
				}))
			: []),
	];
}

/** Whether `dir` is a checkout's `temp/sessions` folder: the parent of the session folders (`sessionFolder`). */
export const isSessionsTempDir = (dir: string): boolean =>
	dir.endsWith(path.sep + path.join(AGENT_DIR, AGENT_FOLDERS.temp, "sessions"));
