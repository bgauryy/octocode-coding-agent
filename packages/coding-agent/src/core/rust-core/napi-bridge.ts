import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { getPackageDir } from "../../config.ts";

interface MutationInspection {
	canonicalPath: string;
	exists: boolean;
	stale: boolean;
	unread: boolean;
	/** SHA-256 of the current bytes; absent when the file does not exist. */
	currentSha256?: string;
}

type FileMutationMode = "edit" | "write" | "delete";

interface FileGuardHandle {
	readonly cwd: string;
	readonly readerName: string;
	setReaderName(name: string): void;
	recordRead(
		path: string,
		sha256?: string | null,
		size?: number | null,
		partial?: boolean | null,
		fromLine?: number | null,
		toLine?: number | null,
	): void;
	recordEdit(path: string, sha256?: string | null, size?: number | null, lineDelta?: number | null): void;
	forget(path: string): void;
	markDroppedFromContext(path: string): void;
	/** Throws with the refusal text when the mutation is not allowed. */
	inspectMutation(path: string, mode: FileMutationMode, display?: string | null): MutationInspection;
}

interface AgentPresence {
	agentId: string;
	runId: string;
	role: string;
	status: string;
	phase: string;
	requests: number;
	totalTokens: number;
	updatedAtMs: number;
}

interface AgentEvent {
	runId: string;
	agentId: string;
	kind: string;
	detail: string;
	createdAtMs: number;
}

interface SqliteMuxHandle {
	write(presence: AgentPresence[], events?: AgentEvent[] | null): void;
	listPresence(): AgentPresence[];
	/** Later calls throw. */
	close(): void;
}

export interface NapiPoolHandle {
	readonly maxConcurrency: number;
	readonly activeRuns: number;
	/** `StartRunRequest` as a JSON string. */
	startRun(runJson: string): void;
	cancelRun(runId: string, userStop?: boolean | null): void;
	/** Any `PoolCommand` JSON; returns false after shutdown. */
	sendCommand(commandJson: string): boolean;
	shutdown(): void;
	/** Queued `PoolEvent`s as JSON strings. */
	drainEvents(): string[];
	/** Next `PoolEvent` JSON; `null` after shutdown or channel close. Do not mix with `drainEvents`. */
	nextEvent(): Promise<string | null>;
}

interface FileEntry {
	path: string;
	sizeBytes: number;
	modifiedMs: number;
}

interface SearchHit {
	path: string;
	line: number;
	text: string;
}

export interface ProcessRow {
	pid: number;
	ppid: number;
	pgid: number;
	stat: string;
	/** UTC epoch seconds; absent when `ps` printed no parsable start time. */
	started?: number | null;
	command: string;
}

interface PathLockInfo {
	path: string;
	owner: string;
	reason: string;
}

interface LockResult {
	acquired: boolean;
	conflicts: PathLockInfo[];
}

interface TeamMessage {
	id: number;
	from: string;
	to: string;
	payloadJson: string;
}

interface TeamCoordinatorHandle {
	lockPaths(agentId: string, paths: string[], reason: string): LockResult;
	unlockPaths(agentId: string, paths?: string[] | null): number;
	listLocks(): PathLockInfo[];
	sendMessage(from: string, to: string, payloadJson: string): number;
	drainMessages(agentId: string): TeamMessage[];
}

interface QueuedEvent {
	lane: string;
	key?: string;
	payloadJson: string;
}

interface EventQueueHandle {
	enqueue(lane: string, payloadJson: string, coalesceKey?: string | null): boolean;
	drainLane(lane: string): QueuedEvent[];
	drainPriority(): QueuedEvent[];
	len(): number;
}

export interface RustCoreNapiAddon {
	version(): string;
	FileGuardHandle: new (cwd: string) => FileGuardHandle;
	SqliteMuxHandle: new (path?: string | null) => SqliteMuxHandle;
	NapiPoolHandle: new (maxConcurrency?: number | null, shellConcurrency?: number | null) => NapiPoolHandle;
	listWorkspaceFiles(root: string, maxEntries?: number | null): Promise<string[]>;
	scanSessionFiles(dir: string, sinceMs?: number | null, limit?: number | null): Promise<FileEntry[]>;
	searchFilesLiteral(root: string, needle: string, maxHits?: number | null): Promise<SearchHit[]>;
	listProcessDescendants(rootPid: number): Promise<ProcessRow[]>;
	isProcessAlive(pid: number): boolean;
	parseSessionJsonl(content: string): string[];
	countSessionEntries(content: string): number;
	TeamCoordinatorHandle: new () => TeamCoordinatorHandle;
	EventQueueHandle: new (maxPerLane?: number | null) => EventQueueHandle;
}

let cached: { addon: RustCoreNapiAddon | undefined } | undefined;

function addonPath(): string {
	return path.join(getPackageDir(), "..", "..", "target", "release", "octocode-core.node");
}

/** Load the in-process addon built by `yarn build:rust:napi`; `undefined` when absent or unloadable. */
export function loadRustCoreNapi(): RustCoreNapiAddon | undefined {
	if (cached) return cached.addon;
	const file = path.resolve(addonPath());
	let addon: RustCoreNapiAddon | undefined;
	if (fs.existsSync(file)) {
		try {
			addon = createRequire(import.meta.url)(file) as RustCoreNapiAddon;
		} catch {
			addon = undefined;
		}
	}
	cached = { addon };
	return addon;
}

export function isRustCoreNapiAvailable(): boolean {
	return loadRustCoreNapi() !== undefined;
}
