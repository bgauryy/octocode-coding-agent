import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import path from "node:path";
import { AGENT_DIR, AGENT_IGNORED } from "../storage/agent-layout.ts";
import { redactSecrets } from "@octocodeai/octocode-common/sanitize";

const execFileAsync = promisify(execFile);

/** Config that keeps the repository's hooks from running in a git command Octocode starts on its own. */
export const NO_HOOKS: readonly string[] = ["-c", "core.hooksPath=/dev/null"];

/**
 * Every git command Octocode starts runs with the repository's `core.fsmonitor` hook off. A checkout the agent or a child
 * wrote can configure that command, and `status`, `diff`, `ls-files --modified` and `add` would run it outside any sandbox.
 */
const NO_FSMONITOR: readonly string[] = ["-c", "core.fsmonitor=false"];

// Project operations must exclude private runtime files even if the repository overrides ignore rules. `MEMORY.md` and
// topic folders in `.octocode/agent/` are not runtime state.
const agentGlob = `**/${AGENT_DIR.split(path.sep).join("/")}`;
const statePatterns = [
	...AGENT_IGNORED.folders.map((name) => `${agentGlob}/${name}/**`),
	...AGENT_IGNORED.files.map((name) => `${agentGlob}/${name}`),
];
export const WORKSPACE_STATE_PATHSPEC: string[] = statePatterns.map((pattern) => `:(top,glob,icase)${pattern}`);
export const EXCLUDE_WORKSPACE_STATE: string[] = statePatterns.map((pattern) => `:(top,glob,icase,exclude)${pattern}`);

/** Refuse to check out or automatically commit a staged or tracked workspace marker or transcript. */
export async function rejectTrackedWorkspaceState(cwd: string, tree: string): Promise<void> {
	if (await git(cwd, ["ls-files", "--cached", `--with-tree=${tree}`, "--", ...WORKSPACE_STATE_PATHSPEC]))
		throw new Error(
			"Git tracks private workspace state under .octocode/agent. Remove it from the index and commit before using worktrees.",
		);
}

const DEFAULT_MAX_BUFFER = 16 * 1024 * 1024;
/** Deadline of a call that names none: long enough for a local merge or worktree add, short of a stalled command. */
const DEFAULT_TIMEOUT_MS = 120_000;

export interface GitOptions {
	/** Variables added to the process environment (e.g. `GIT_INDEX_FILE`, `GIT_OPTIONAL_LOCKS`). */
	env?: NodeJS.ProcessEnv;
	/** Return stdout as git wrote it instead of without trailing whitespace. */
	raw?: boolean;
	timeoutMs?: number;
	/** Kills git when it aborts; the call then rejects with a `GitError`. */
	signal?: AbortSignal;
	/** Output cap in bytes (default 16 MB); beyond it the call rejects with a `GitError` whose `overflow` is true. */
	maxBuffer?: number;
}

/**
 * Why a git call failed. `message` is git's stderr, or the spawn error when git wrote none, with credentials redacted:
 * git repeats a URL as given in some messages (a failed submodule clone), and the spawn error repeats the command line,
 * and callers show the message to the model and the user. The fields let a caller
 * map the failure itself: a timeout (`timedOut`), a plain non-zero exit (`exitCode`, e.g. 1 for "no match"), or output
 * past `maxBuffer` (`overflow`, with the `stdout` that fit).
 */
export class GitError extends Error {
	readonly timedOut: boolean;
	readonly exitCode: unknown;
	readonly overflow: boolean;
	readonly stdout: string;
	constructor(message: string, cause: unknown) {
		super(message);
		const failure = cause as { killed?: unknown; code?: unknown; stdout?: unknown };
		this.name = "GitError";
		this.timedOut = failure.killed === true;
		this.exitCode = failure.code;
		this.overflow = failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
		this.stdout = typeof failure.stdout === "string" ? failure.stdout : "";
	}
}

/**
 * Runs `git args` in `cwd` with no terminal prompt (`GIT_TERMINAL_PROMPT=0`), no optional lock (a read such as `status`
 * never holds `index.lock` against the user's own git), the fsmonitor hook off, a 16 MB output buffer and a deadline
 * (`DEFAULT_TIMEOUT_MS` unless `timeoutMs` names one). Resolves to stdout without trailing whitespace; rejects with a `GitError`.
 */
export async function git(cwd: string, args: readonly string[], options: GitOptions = {}): Promise<string> {
	try {
		const { stdout } = await execFileAsync("git", [...NO_FSMONITOR, ...args], {
			cwd,
			maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER,
			env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", ...options.env, GIT_TERMINAL_PROMPT: "0" },
			// 0 or no deadline: the default, never an unbounded call.
			timeout: options.timeoutMs !== undefined && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS,
			...(options.signal ? { signal: options.signal } : {}),
			windowsHide: true,
		});
		return options.raw ? stdout : stdout.trimEnd();
	} catch (error) {
		const stderr = (error as { stderr?: string }).stderr?.trim();
		throw new GitError(redactSecrets(stderr || errorMessage(error)), error);
	}
}

/** `git` that resolves to undefined instead of rejecting: for probes whose failure is an answer. */
export const gitQuiet = (cwd: string, args: readonly string[], options?: GitOptions): Promise<string | undefined> =>
	git(cwd, args, options).catch(() => undefined);
