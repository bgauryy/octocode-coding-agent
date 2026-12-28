import { mapConcurrent } from "@octocodeai/octocode-common/map-concurrent";
import fs from "node:fs";
import path from "node:path";
import { AGENT_DIR, AGENT_FOLDERS } from "../../storage/agent-layout.ts";
import { listSessionHeaders } from "../../core/session-manager/header-listing.ts";
import { readSessionHeaderForDiscovery } from "../../core/session-manager/storage.ts";
import { type Db, type SessionExtra, type sessions, workspaces } from "../../../../db/src/api.ts";
import { runningPid } from "../shared/session-liveness.ts";
import { globalPaths, agentTmpDir, sessionDirName } from "../shared/home.ts";
import { isCurrentWorkspace } from "../../storage/workspace.ts";
import { indexSidecars } from "../../core/session-manager/sidecars.ts";
import { childFolderDeleted, realDirectory, rootBinding, entryStamp } from "./sweep-fs.ts";
import type { SweepSkip, SweepPlan } from "./sweep-types.ts";

/** What the sweep knows about a session: which of them Octocode lists, which are running, and every root to sweep. */

/**
 * Ids of every session Octocode has a file for, in each session dir a session ran from. Octocode lists an
 * unreadable dir as empty, so each dir is read first: one that turned unreadable since the sweep checked it rejects, and
 * the sweep then removes nothing.
 */
export async function sessionIds(dirs: readonly string[]): Promise<Set<string>> {
	// Ids only: each file's header, never its transcript (a full listing parses every session and keeps its text).
	const lists = await Promise.all(
		dirs.map(async (dir) => {
			await fs.promises.readdir(dir);
			return listSessionHeaders(undefined, dir);
		}),
	);
	return new Set(lists.flat().map((info) => info.id));
}

/**
 * Recorded session dirs by whether they can be read now. An `unreadable` one (unmounted, no permission, gone from a place
 * this pass does not read) may still hold sessions. A deleted subagent's (`childRoots`) is in neither: it holds none.
 */
export async function sessionDirStates(
	dirs: readonly string[],
	childRoots: readonly string[],
): Promise<{ readable: string[]; unreadable: Set<string> }> {
	const readable: string[] = [];
	const unreadable = new Set<string>();
	await mapConcurrent(dirs, 8, async (dir) => {
		const listed = await fs.promises.readdir(dir).then(
			() => true,
			() => false,
		);
		if (listed) readable.push(dir);
		else if (!(await deletedChild(childRoots, dir))) unreadable.add(dir);
	});
	return { readable, unreadable };
}

async function deletedChild(childRoots: readonly string[], target: string): Promise<boolean> {
	for (const root of childRoots) if (await childFolderDeleted(root, target)) return true;
	return false;
}

/** Whether the session of `row` is open in a running process (`shared/session-liveness`); false without a row. */
export const running = (row: Pick<SessionExtra, "pid" | "pid_started"> | undefined) =>
	runningPid(row?.pid, row?.pid_started) !== undefined;

/** A session id's folder name, or none for a malformed id (`sessionDirName` refuses it): one bad row skips, not the sweep. */
export function folderName(id: string): string[] {
	try {
		return [sessionDirName(id)];
	} catch {
		return [];
	}
}

/** Session folder names are lossy. Never assign shared storage to just one of its owners. */
function sharedFolders(ids: Iterable<string>): Set<string> {
	const owners = new Map<string, string>();
	const shared = new Set<string>();
	for (const id of ids) {
		const name = folderName(id)[0];
		if (!name) continue;
		const owner = owners.get(name);
		if (owner !== undefined && owner !== id) shared.add(name);
		owners.set(name, id);
	}
	return shared;
}

async function directoryOrMissing(dir: string): Promise<boolean> {
	try {
		return (await fs.promises.lstat(dir)).isDirectory();
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT";
	}
}

/** One place cleanup looks: a workspace's `.octocode/agent` or the global agent folder. */
export interface SweepScope {
	label: string;
	workspaceId?: string;
	/** The folder that holds the workspace's subagent folders (`temp/agents`). */
	childRoot?: string;
	/** Session data roots (`session-data`, `temp/sessions`). */
	durable?: string;
	temp?: string;
	/** Where a session's folders live when its transcript expires from this scope. */
	folderRoots: string[];
	/** Directories holding session JSONL. */
	transcripts: string[];
	/** The workspace scratch folder (`agentTmpDir`), when it and its parent are real directories. */
	scratch?: string;
}

/**
 * Every root a pass looks at: each registered workspace whose root still exists, and the global agent sessions root. A workspace that is gone is listed as skipped, never removed.
 */
export async function sweepScopes(
	db: Db,
	env: NodeJS.ProcessEnv,
): Promise<{ scopes: SweepScope[]; skipped: SweepSkip[] }> {
	const scopes: SweepScope[] = [];
	const skipped: SweepSkip[] = [];
	const seen = new Set<string>();
	for (const workspace of workspaces.list(db)) {
		if (seen.has(workspace.root)) continue;
		seen.add(workspace.root);
		if (!(await realDirectory(workspace.root))) {
			skipped.push({ path: workspace.root, reason: "workspace root is missing" });
			continue;
		}
		if (!isCurrentWorkspace(workspace)) {
			skipped.push({ path: workspace.root, reason: "workspace identity changed" });
			continue;
		}
		const state = path.join(workspace.root, AGENT_DIR);
		const durable = path.join(state, AGENT_FOLDERS.sessionData);
		const temp = path.join(state, AGENT_FOLDERS.temp, "sessions");
		const scratch = agentTmpDir(workspace.root);
		const roots = [path.dirname(state), state, durable, path.dirname(temp), temp];
		if (!(await Promise.all(roots.map(directoryOrMissing))).every(Boolean)) {
			skipped.push({ path: state, reason: "session storage is linked or unreadable" });
			continue;
		}
		scopes.push({
			label: workspace.root,
			workspaceId: workspace.id,
			childRoot: path.join(state, AGENT_FOLDERS.temp, "agents"),
			durable,
			temp,
			folderRoots: [durable, temp],
			transcripts: [path.join(state, AGENT_FOLDERS.sessions)],
			...((await realDirectory(path.dirname(scratch))) && (await realDirectory(scratch)) ? { scratch } : {}),
		});
	}
	const global = path.join(globalPaths(env).agentState, "sessions");
	if ((await directoryOrMissing(path.dirname(global))) && (await directoryOrMissing(global)))
		scopes.push({
			label: global,
			durable: global,
			temp: global,
			folderRoots: [global],
			transcripts: [],
		});
	return { scopes, skipped };
}

/** The subagent folders' parents of `scopes`. */
export const childRootsOf = (scopes: readonly SweepScope[]): string[] =>
	scopes.flatMap((scope) => scope.childRoot ?? []);

export interface Transcript {
	file: string;
	id: string;
	mtime: number;
	stamp: string;
	siblings: string[];
	/** The directory holding it. */
	dir: string;
}

/**
 * The JSONL files of a scope's transcript directories with their session ids (from the header; a file without a readable
 * header is not listed, so it is kept). A directory that is missing has none; one that cannot be read makes the whole
 * scope unreadable (undefined), so none of its sessions is judged. Links are not followed.
 */
async function scanTranscripts(scope: SweepScope): Promise<{ files: Transcript[]; unreadable?: string }> {
	const files: Transcript[] = [];
	for (const dir of scope.transcripts) {
		let entries: fs.Dirent[];
		try {
			if (!(await fs.promises.lstat(dir)).isDirectory()) return { files, unreadable: dir };
			entries = await fs.promises.readdir(dir, { withFileTypes: true });
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
			return { files, unreadable: dir };
		}
		const sidecars = indexSidecars(
			dir,
			entries.map((entry) => entry.name),
		);
		for (const entry of entries) {
			if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
			const file = path.join(dir, entry.name);
			const stat = await fs.promises.lstat(file).catch(() => undefined);
			const header = stat?.isFile() ? readSessionHeaderForDiscovery(file) : null;
			if (stat && header)
				files.push({
					file,
					id: header.id,
					mtime: stat.mtimeMs,
					stamp: entryStamp(stat),
					siblings: sidecars.get(entry.name) ?? [],
					dir,
				});
		}
	}
	return { files };
}

/**
 * Discovery may skip a damaged header. Only a missing file under an accessible directory proves absence, or one whose
 * subagent folder was deleted whole from one of `childRoots`.
 */
export async function confirmedMissing(file: string, childRoots: readonly string[]): Promise<boolean> {
	if (!path.isAbsolute(file)) return false;
	try {
		await fs.promises.lstat(file);
		return false;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
		return Boolean(await realDirectory(path.dirname(file))) || (await deletedChild(childRoots, file));
	}
}

type Locations = ReadonlyMap<string, { file: string | null }>;
export async function uncertainFiles(
	rows: Locations,
	mirrors: ReadonlyMap<string, string>,
	candidates: readonly string[],
	childRoots: readonly string[],
) {
	const ids = candidates.filter((id) => rows.get(id)?.file != null || mirrors.has(id));
	const uncertain = await mapConcurrent(ids, 8, async (id) => {
		const catalog = rows.get(id)?.file;
		const mirror = mirrors.get(id);
		if (catalog != null && mirror !== undefined && catalog !== mirror) return true;
		return !(await confirmedMissing(catalog ?? mirror!, childRoots));
	});
	return ids.filter((_, i) => uncertain[i]);
}

/** Keep just the bindings needed to validate the planned removals. */
export async function bindPlan(
	plan: SweepPlan,
	byId: ReadonlyMap<string, sessions.RetentionRow>,
	mirrors: ReadonlyMap<string, string>,
) {
	const affected = new Set([...plan.orphans, ...plan.forgets.map(({ id }) => id)]);
	const bindings = new Map<string, string>();
	for (const candidate of plan.candidates) {
		if (candidate.session) affected.add(candidate.session);
		let binding = bindings.get(candidate.root);
		if (!binding) {
			binding = await rootBinding(candidate.root);
			if (!binding) throw new Error(`Cannot verify cleanup directory ${candidate.root}`);
			bindings.set(candidate.root, binding);
		}
		candidate.rootBinding = binding;
	}
	for (const id of affected) {
		const row = byId.get(id);
		const mirror = mirrors.get(id);
		if (mirror !== undefined) plan.mirrorFiles.push([id, mirror]);
		if (row) plan.owners.push({ id, workspace_id: row.workspace_id, dir: row.dir, file: row.file });
	}
}

/** Resolve duplicate IDs and mismatched paths across all roots before considering any deletion. */
export async function scanScopes(
	scopes: readonly SweepScope[],
	byId: ReadonlyMap<string, sessions.RetentionRow>,
	mirrors: ReadonlyMap<string, string>,
	listedIds: Set<string>,
	current: string | undefined,
	skipped: SweepSkip[],
) {
	const seen = new Set<string>();
	const ambiguous = new Set<string>();
	const scanned: { scope: SweepScope; files: Transcript[] }[] = [];
	for (const scope of scopes) {
		const { files, unreadable: bad } = await scanTranscripts(scope);
		for (const file of files) {
			listedIds.add(file.id);
			const row = byId.get(file.id);
			const owner = row?.workspace_id;
			const registered = row?.file;
			if (
				(mirrors.has(file.id) && mirrors.get(file.id) !== file.file) ||
				seen.has(file.id) ||
				(owner && owner !== scope.workspaceId) ||
				(registered && registered !== file.file)
			)
				ambiguous.add(file.id);
			seen.add(file.id);
		}
		if (bad) {
			skipped.push({ path: bad, reason: "transcript directory cannot be read; its sessions are kept" });
			continue;
		}

		scanned.push({ scope, files });
	}
	for (const id of await uncertainFiles(
		byId,
		mirrors,
		[...new Set([...byId.keys(), ...mirrors.keys()])].filter((id) => !listedIds.has(id)),
		childRootsOf(scopes),
	))
		ambiguous.add(id);
	const protectedNames = sharedFolders([
		...byId.keys(),
		...mirrors.keys(),
		...listedIds,
		...(current ? [current] : []),
	]);
	for (const id of ambiguous) for (const name of folderName(id)) protectedNames.add(name);
	return { scanned, protectedNames };
}
