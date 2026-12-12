export type { CatalogEntry, CatalogRow, SessionExtra, SessionLinks };
import type { ActivityTone } from "@octocodeai/octocode-contracts";
import {
	type AgentDb,
	agentRunChildren,
	type CatalogEntry,
	closeIdleWorkspaceFiles,
	type DbWriter,
	type CatalogRow,
	meta,
	type SessionExtra,
	type SessionLinks,
	sessionLinks,
	sessions,
} from "../../../../db/src/api.ts";
import { agentDbWriter } from "../../storage/database.ts";
import {
	everyWorkspaceFile,
	existingWorkspaceFile,
	existingWorkspaceFileById,
	openWorkspacePaths,
} from "../../storage/workspace-database.ts";
import { EXCLUDE_WORKSPACE_STATE, git } from "../../utils/git-run.ts";
import { currentSessionWorkspace } from "../shared/home.ts";
import { processStartTime } from "../shared/process.ts";
import { sanitizeTerminalText } from "@octocodeai/octocode-common/sanitize";

interface SessionStats {
	cost: number;
	tokens: number;
	filesChanged: number;
	/** Part of the usage came from a model without pricing. */
	unpriced: boolean;
	branch?: string;
	head?: string;
}

/** Text on one line, whole: terminal controls stripped, whitespace collapsed. The form text for the model takes. */
export const flatLine = (text: string): string => sanitizeTerminalText(text).replace(/\s+/g, " ").trim();

/** `flatLine` of at most `max` characters, for a terminal row. */
export function shownLine(text: string, max: number): string {
	// By code point, so a cut never splits a surrogate pair (an emoji).
	// oxlint-disable-next-line typescript/no-misused-spread -- a code-point cut is intended, as the comment above says
	const line = [...flatLine(text)];
	return line.length > max ? `${line.slice(0, max - 1).join("")}…` : line.join("");
}

/** Runs git off the event loop; rejects on failure or after 2 s. */
const sessionGit = (cwd: string, args: string[]) => git(cwd, args, { timeoutMs: 2000 });

/**
 * The checked-out branch of `cwd` (`HEAD` short name; undefined on a detached HEAD) and the HEAD commit; both undefined
 * outside git or before the first commit. Never rejects.
 */
export async function gitState(cwd: string): Promise<{ branch?: string; head?: string }> {
	try {
		const [head = "", branch = ""] = (await sessionGit(cwd, ["rev-parse", "HEAD", "--abbrev-ref", "HEAD"]))
			.trim()
			.split("\n");
		return {
			...(branch && branch !== "HEAD" ? { branch: shownLine(branch, 120) } : {}),
			...(/^[0-9a-f]{7,64}$/.test(head) ? { head } : {}),
		};
	} catch {
		return {};
	}
}

/** Changed or untracked paths in the working tree of `cwd` (0 outside git or when git is slow). Never rejects. */
export async function gitDirty(cwd: string): Promise<number> {
	try {
		return (await sessionGit(cwd, ["status", "--porcelain", "--", ...EXCLUDE_WORKSPACE_STATE]))
			.split("\n")
			.filter(Boolean).length;
	} catch {
		return 0;
	}
}

/** Commits from `from` to `to`, or undefined when git cannot tell (e.g. `from` was rewritten away). Never rejects. */
export async function gitCommitsBetween(cwd: string, from: string, to: string): Promise<number | undefined> {
	try {
		return Number((await sessionGit(cwd, ["rev-list", "--count", `${from}..${to}`])).trim());
	} catch {
		return undefined;
	}
}

const WORKSPACE_IDLE_MS = 60_000;

/** The session extras: one row per Octocode session this feature has run. */
export class SessionIndex {
	readonly agent: AgentDb;
	/** The writer of the same database file: the per-turn bookkeeping (`…Later`) goes there, off this thread. */
	private readonly writer: () => DbWriter;
	private readonly workspaceFiles: () => readonly AgentDb[];
	private readonly customWorkspaceFiles: boolean;
	/** `workspaceFiles`: the files holding workspace rows apart from `agent` (default: every one beside it). */
	constructor(agent: AgentDb, writer?: () => DbWriter, workspaceFiles?: () => readonly AgentDb[]) {
		this.agent = agent;
		this.writer = writer ?? (() => agentDbWriter(agent));
		this.customWorkspaceFiles = workspaceFiles !== undefined;
		this.workspaceFiles = workspaceFiles ?? (() => everyWorkspaceFile(agent));
	}

	/** The file holding the active workspace's rows (`cwd` or `currentSessionWorkspace()`), or `agent` when unsplit. */
	current(cwd = currentSessionWorkspace()): AgentDb {
		if (this.customWorkspaceFiles || !cwd) return this.agent;
		return existingWorkspaceFile(this.agent, cwd) ?? this.agent;
	}

	/** The files holding workspace rows: all of them when `all` is true, or only `agent` and `current(cwd)` when false. */
	files(all = true, cwd?: string): AgentDb[] {
		if (!all && !this.customWorkspaceFiles) {
			const current = this.current(cwd);
			return current === this.agent ? [this.agent] : [this.agent, current];
		}
		return [this.agent, ...this.workspaceFiles()];
	}

	/** Borrow all workspace connections for synchronous work, closing newly opened ones afterwards. */
	withAllFiles<T>(fn: (files: readonly AgentDb[]) => T): T {
		return this.withFiles(true, undefined, fn);
	}

	private withFiles<T>(all: boolean, cwd: string | undefined, fn: (files: readonly AgentDb[]) => T): T {
		if (this.customWorkspaceFiles) return fn(this.files(all, cwd));
		if (!all) {
			const current = this.current(cwd);
			const result = fn(current === this.agent ? [this.agent] : [this.agent, current]);
			closeIdleWorkspaceFiles(WORKSPACE_IDLE_MS, Date.now(), new Set([current.file]));
			return result;
		}
		const keep = openWorkspacePaths(this.agent);
		const current = this.current(cwd);
		if (current !== this.agent) keep.add(current.file);
		try {
			return fn(this.files(true, cwd));
		} finally {
			closeIdleWorkspaceFiles(0, Date.now() + 1, keep);
		}
	}

	/*
	 * The writes a live session makes after every turn and at its end (`…Later`: usage, git state, catalog row, name,
	 * end) go through the database writer in the order asked: this thread never waits for another process's write lock.
	 * Each resolves after its commit and rejects when the writer could not run it.
	 */

	statsLater(id: string, stats: SessionStats): Promise<void> {
		return this.writer().post({ kind: "session-stats", id, stats: statsRow(stats) });
	}

	/** Records where git stood, without touching the stats. */
	gitLater(id: string, state: { branch?: string; head?: string }): Promise<void> {
		return this.writer().post({ kind: "session-git", id, branch: state.branch ?? null, head: state.head ?? null });
	}

	/** `saveCatalog` through the writer. */
	catalogLater(id: string, entry: CatalogEntry): Promise<void> {
		return this.writer().post({ kind: "session-catalog", id, entry });
	}

	/** Records session `id`'s new name (undefined clears it) and the file's modification time after the name was written. */
	titleLater(
		id: string,
		title: string | undefined,
		source: string | undefined,
		fileMtime: number | null,
		owner: { cwd: string; file: string },
	): Promise<void> {
		return this.writer().post({ kind: "session-title", id, ...titleRow(title, source), fileMtime, owner });
	}

	/** The light's tone of session `id`, which this process has open (`sessions.setActivity`), through the writer. */
	activityLater(id: string, tone: ActivityTone): Promise<void> {
		return this.writer().post({ kind: "session-activity", id, pid: process.pid, activity: tone });
	}

	/** `end` through the writer, after this session's writes still queued. */
	endLater(id: string): Promise<void> {
		return this.writer().post({ kind: "session-end", id, pid: process.pid });
	}

	get(id: string): SessionExtra | undefined {
		return sessions.byId(this.agent.db, id);
	}

	/** Extras of the given sessions in one query, by id; sessions without a row are absent. */
	getMany(ids: readonly string[]): Map<string, SessionExtra> {
		return sessions.byIds(this.agent.db, ids);
	}

	/** Extras of the given sessions, by id. */
	extras(ids: readonly string[]): Map<string, SessionExtra> {
		return this.getMany(ids);
	}

	/** What the database links to each of the given sessions: the `ongoing` backlog items it holds and the team agent it runs as. */
	links(ids: readonly string[], all = true, cwd?: string): Map<string, SessionLinks> {
		return this.withFiles(all, cwd, (files) => {
			const links = new Map<string, SessionLinks>();
			for (const file of files)
				for (const [id, found] of sessionLinks.linksOf(file.db, ids)) {
					const known = links.get(id);
					if (!known) links.set(id, found);
					else {
						known.items = [...known.items, ...found.items].slice(0, sessionLinks.MAX_SESSION_ITEMS);
						known.agent = found.agent ?? known.agent;
					}
				}
			return links;
		});
	}

	/** How many child agents each of `ids` started directly, from the agent run history. */
	childCounts(ids: readonly string[], all = true, cwd?: string): Map<string, number> {
		return this.withFiles(all, cwd, (files) => {
			const counts = new Map<string, number>();
			for (const file of files)
				for (const [id, n] of agentRunChildren.countBySession(file.db, ids)) counts.set(id, (counts.get(id) ?? 0) + n);
			return counts;
		});
	}

	/** Ids of the sessions that held or hold item `B<seq>` (of repository `repo`, or of any without it). */
	heldItem(seq: number, repo?: string): Set<string> {
		if (repo !== undefined && !this.customWorkspaceFiles) {
			const keep = openWorkspacePaths(this.agent);
			const current = this.current();
			if (current !== this.agent) keep.add(current.file);
			try {
				const target = existingWorkspaceFileById(this.agent, repo);
				const files = target && target !== this.agent ? [this.agent, target] : [this.agent];
				return new Set(files.flatMap((file) => sessionLinks.heldItem(file.db, seq, repo)));
			} finally {
				closeIdleWorkspaceFiles(0, Date.now() + 1, keep);
			}
		}
		return this.withFiles(
			true,
			undefined,
			(files) => new Set(files.flatMap((file) => sessionLinks.heldItem(file.db, seq, repo))),
		);
	}

	/** This process has the session open now, from session dir `dir` when known. Keeps what earlier runs recorded. */
	start(id: string, dir?: string): void {
		sessions.start(this.agent.db, id, process.pid, processStartTime(process.pid) ?? null, dir ?? null);
	}

	/** The session's process has ended: it is no longer live. */
	end(id: string): void {
		sessions.clearPid(this.agent.db, id, process.pid);
	}

	/** The catalog rows (sessions with a recorded file), those of sessions that ran in `scope.cwd` when given. */
	catalog(scope: { cwd?: string } = {}): CatalogRow[] {
		return sessions.catalog(this.agent.db, scope.cwd);
	}

	/** Records what the transcript of session `id` says (its name, first prompt, size and times) for a quick listing. */
	saveCatalog(id: string, entry: CatalogEntry): void {
		sessions.saveCatalog(this.agent.db, id, entry);
	}

	all(): SessionExtra[] {
		return sessions.all(this.agent.db);
	}

	forget(id: string): void {
		sessions.forget(this.agent.db, this.agent.mirror.db, id);
	}

	/** Removes everything the database holds for the given sessions, mirror included (`sessions.erase`). */
	erase(ids: readonly string[]): void {
		sessions.erase(this.agent.db, this.agent.mirror.db, ids);
		this.withAllFiles((files) => {
			for (const file of files) if (file !== this.agent) sessions.eraseRows(file.db, ids);
		});
	}

	/** Session dirs other than Octocode's default that a session ran from (meta `session_dirs`): the sweep lists their sessions too. */
	sessionDirs(): string[] {
		const raw = meta.read(this.agent.db, SESSION_DIRS_KEY) ?? "[]";
		let dirs: unknown;
		try {
			dirs = JSON.parse(raw);
		} catch (cause) {
			throw new Error("Invalid session_dirs JSON", { cause });
		}
		if (!Array.isArray(dirs) || !dirs.every((dir): dir is string => typeof dir === "string" && dir.length > 0))
			throw new Error("Invalid session_dirs directory list");
		return dirs;
	}

	addSessionDir(dir: string): void {
		this.agent.transaction(() => {
			const dirs = this.sessionDirs();
			if (!dirs.includes(dir)) meta.write(this.agent.db, SESSION_DIRS_KEY, JSON.stringify([...dirs, dir]));
		});
	}
}

const SESSION_DIRS_KEY = "session_dirs";

/** The stored stats of this process's session. */
const statsRow = (stats: SessionStats) => ({
	cost: stats.cost,
	tokens: stats.tokens,
	filesChanged: stats.filesChanged,
	unpriced: stats.unpriced,
	branch: stats.branch ?? null,
	head: stats.head ?? null,
	pid: process.pid,
	pidStarted: processStartTime(process.pid) ?? null,
});

/** A name and who gave it (`user` unless said); both null clear it. */
const titleRow = (title: string | undefined, source: string | undefined) => ({
	title: title ?? null,
	source: title ? (source ?? "user") : null,
});
