import fs from "node:fs";
import path from "node:path";
import {
	type AgentDb,
	type Db,
	type WorkspaceGit,
	type WorkspaceIdentity,
	hasOpenSharedConnection,
	isBusy,
	onSharedConnectionsClosed,
	transactionWhenReady,
	withoutWaiting,
	workspaces,
} from "../../../db/src/api.ts";
import { workspaceGit } from "../utils/git-repository.ts";
import { openWorkspaceFile, sharedAgentDb, sharedWorkspaceFile, workspaceFilesDir } from "./database.ts";
import { readWorkspaceIdentity, workspaceIdentity } from "./workspace.ts";

type Registration = WorkspaceIdentity & { git?: WorkspaceGit | null };

const registration = (source: string | WorkspaceIdentity): Registration => {
	const identity = typeof source === "string" ? workspaceIdentity(source) : source;
	return { ...identity, git: workspaceGit(identity.root) };
};

/** Bind the on-disk declaration to this database before reading or writing workspace-owned records. */
export function registeredWorkspace(
	source: string | WorkspaceIdentity,
	agent: AgentDb = sharedAgentDb(),
): WorkspaceIdentity {
	const workspace = registration(source);
	workspaces.register(agent.db, workspace);
	return identityOf(workspace);
}

const identityOf = ({ id, root, name, binding }: Registration): WorkspaceIdentity => ({ id, root, name, binding });

/** Try idempotent metadata updates without a write lock on the read-only path. Only contention waits. */
async function metadataWhenReady<T>(agent: AgentDb, update: () => T, signal?: AbortSignal): Promise<T> {
	try {
		return withoutWaiting(agent.db, update);
	} catch (error) {
		if (!isBusy(error)) throw error;
		return transactionWhenReady(agent, update, signal);
	}
}

/** A workspace and the database holding its rows. */
export interface WorkspaceDb {
	agent: AgentDb;
	workspace: WorkspaceIdentity;
}

/** Keys of workspaces this process bound, by machine file and workspace id: a key never changes once claimed. */
const boundKeys = new Map<string, string>();
// A file closed and recreated in this process may bind another key.
onSharedConnectionsClosed(() => boundKeys.clear());

/**
 * The key of the workspace file holding `workspace`'s rows, registered in `machine`: the key its repository's checkouts
 * share (`workspaces.claimDbKey`), proposing the main checkout's id for a linked worktree, else its own id.
 */
function dbKey(machine: AgentDb, workspace: Registration): string {
	const bound = `${machine.file}\0${workspace.id}`;
	const known = boundKeys.get(bound) ?? workspaces.byId(machine.db, workspace.id)?.dbKey;
	const key =
		known ??
		workspaces.claimDbKey(
			machine.db,
			workspace.id,
			(workspace.git?.linkedWorktree &&
				workspaces
					.inRepository(machine.db, workspace.git.commonDir)
					.find((other) => other.git?.linkedWorktree === false)?.id) ||
				workspace.id,
		);
	if (key === undefined) throw new Error(`Workspace ${workspace.id} is not registered in ${machine.file}.`);
	if (known !== undefined || workspace.git !== undefined) boundKeys.set(bound, key);
	return key;
}

/** The machine connection each workspace connection was opened from: its session rows live there. */
const machines = new WeakMap<Db, Db>();

/**
 * The connection holding the session rows for `db`: the machine file a workspace connection was opened from, else
 * `db` itself (a machine connection, or any connection while workspace files are off).
 */
export function sessionRowsOf(db: Db): Db {
	return machines.get(db) ?? db;
}

/** Claiming the first file key can write even when registration was only a read. */
function fileKey(machine: AgentDb, workspace: Registration): string | undefined {
	return workspaceFilesDir(machine.file) === undefined ? undefined : dbKey(machine, workspace);
}

/** Open only after the machine's metadata transaction has released its write lock. */
function fileOf(machine: AgentDb, key: string | undefined, env: NodeJS.ProcessEnv): AgentDb {
	if (key === undefined) return machine;
	const file = sharedWorkspaceFile(key, env, machine.file);
	machines.set(file.db, machine.db);
	return file;
}

/**
 * Every workspace file of the machine file `machine` that exists (none while workspace files are off), for work across
 * workspaces: session links, purges, maintenance.
 */
export function everyWorkspaceFile(machine: AgentDb, env: NodeJS.ProcessEnv = process.env): AgentDb[] {
	const dir = workspaceFilesDir(machine.file);
	if (dir === undefined) return [];
	const keys = new Set(workspaces.list(machine.db).flatMap((workspace) => workspace.dbKey ?? []));
	return [...keys]
		.filter((key) => fs.existsSync(path.join(dir, `${key}.db`)))
		.map((key) => {
			const file = sharedWorkspaceFile(key, env, machine.file);
			machines.set(file.db, machine.db);
			return file;
		});
}

/** Paths of workspace files of `machine` whose shared connections are already open in this process. */
export function openWorkspacePaths(machine: AgentDb): Set<string> {
	const dir = workspaceFilesDir(machine.file);
	if (dir === undefined) return new Set();
	const keys = new Set(workspaces.list(machine.db).flatMap((workspace) => workspace.dbKey ?? []));
	const open = new Set<string>();
	for (const key of keys) {
		const file = path.join(dir, `${key}.db`);
		if (hasOpenSharedConnection(file)) open.add(file);
	}
	return open;
}

/** Existing workspace file for `id` without registering or creating state; undefined when unsplit or absent on disk. */
export function existingWorkspaceFileById(
	machine: AgentDb,
	id: string,
	env: NodeJS.ProcessEnv = process.env,
): AgentDb | undefined {
	const dir = workspaceFilesDir(machine.file);
	if (dir === undefined) return undefined;
	const key = boundKeys.get(`${machine.file}\0${id}`) ?? workspaces.byId(machine.db, id)?.dbKey;
	if (!key || !fs.existsSync(path.join(dir, `${key}.db`))) return undefined;
	const file = sharedWorkspaceFile(key, env, machine.file);
	machines.set(file.db, machine.db);
	return file;
}

/** Existing workspace file for `source` without creating a marker or registering it; undefined when unsplit or absent. */
export function existingWorkspaceFile(
	machine: AgentDb,
	source: string | WorkspaceIdentity,
	env: NodeJS.ProcessEnv = process.env,
): AgentDb | undefined {
	const identity = typeof source === "string" ? readWorkspaceIdentity(source) : source;
	return identity ? existingWorkspaceFileById(machine, identity.id, env) : undefined;
}

/**
 * The database holding the rows of the workspace at `source` (backlog, team, events, jobs, timers, leases, edits, runs),
 * with the workspace registered in it and in the machine file. That is its workspace file, which a linked worktree
 * shares with its main checkout (keeping its own board), or the machine file while workspace files are off
 * (`workspaceFilesDir`). Machine-wide rows (sessions, memories, usage, trust, providers) stay in `sharedAgentDb`.
 */
export function workspaceDb(source: string | WorkspaceIdentity, env: NodeJS.ProcessEnv = process.env): WorkspaceDb {
	const machine = sharedAgentDb(env);
	const workspace = registration(source);
	workspaces.register(machine.db, workspace);
	const agent = fileOf(machine, fileKey(machine, workspace), env);
	if (agent !== machine) workspaces.register(agent.db, workspace);
	return { agent, workspace: identityOf(workspace) };
}

/**
 * `workspaceDb` on a connection the caller opened on a machine file (`openAgentDb`): an independent connection on the
 * workspace file, which the caller closes, or `machine` itself while workspace files are off.
 */
export function openWorkspaceDb(
	machine: AgentDb,
	source: string | WorkspaceIdentity,
	env: NodeJS.ProcessEnv = process.env,
): WorkspaceDb {
	const workspace = registration(source);
	workspaces.register(machine.db, workspace);
	const key = fileKey(machine, workspace);
	if (key === undefined) return { agent: machine, workspace: identityOf(workspace) };
	const agent = openWorkspaceFile(key, env, machine.file);
	machines.set(agent.db, machine.db);
	try {
		workspaces.register(agent.db, workspace);
	} catch (error) {
		agent.close();
		throw error;
	}
	return { agent, workspace: identityOf(workspace) };
}

/** `workspaceDb` where a contended registration waits asynchronously. */
export async function workspaceDbWhenReady(
	source: string | WorkspaceIdentity,
	signal?: AbortSignal,
	env: NodeJS.ProcessEnv = process.env,
): Promise<WorkspaceDb> {
	signal?.throwIfAborted();
	const machine = sharedAgentDb(env);
	const workspace = registration(source);
	const key = await metadataWhenReady(
		machine,
		() => {
			workspaces.register(machine.db, workspace);
			return fileKey(machine, workspace);
		},
		signal,
	);
	const agent = fileOf(machine, key, env);
	if (agent !== machine) await metadataWhenReady(agent, () => workspaces.register(agent.db, workspace), signal);
	return { agent, workspace: identityOf(workspace) };
}

/**
 * The database holding the rows of registered workspace `id`, for a caller holding only its id (a web view, a CLI
 * naming another workspace). Undefined when the machine file has no such workspace.
 */
export function registeredWorkspaceDb(id: string, env: NodeJS.ProcessEnv = process.env): WorkspaceDb | undefined {
	const machine = sharedAgentDb(env);
	const found = workspaces.byId(machine.db, id);
	if (!found) return undefined;
	const workspace: Registration = { ...identityOf({ ...found }), git: found.git };
	const agent = fileOf(machine, fileKey(machine, workspace), env);
	if (agent !== machine) workspaces.register(agent.db, workspace);
	return { agent, workspace: identityOf(workspace) };
}

/**
 * `registeredWorkspaceDb(id).agent`, for a caller that must have its rows: throws when the machine file has no such
 * workspace, since falling back to the machine file would put that workspace's rows in the wrong file.
 */
export function registeredWorkspaceAgent(id: string, env: NodeJS.ProcessEnv = process.env): AgentDb {
	const found = registeredWorkspaceDb(id, env);
	if (!found) throw new Error(`Workspace ${id} is not registered in ${sharedAgentDb(env).file}.`);
	return found.agent;
}
