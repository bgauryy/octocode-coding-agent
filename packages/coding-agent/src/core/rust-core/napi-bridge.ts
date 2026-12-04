import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { getPackageDir } from "../../config.ts";

/** Wire protocols the runtime's model endpoint names; mirrors `ProviderWireApi` in `crates/octocode-core-contracts/src/messages.rs`. */
export type ProviderWireApi =
	| "openai-completions"
	| "openai-responses"
	| "anthropic-messages"
	| "google-gemini"
	| "google-generative-ai";

/** The model endpoint of a run; mirrors `ModelEndpointConfig` in the contracts crate. */
export interface RustModelEndpointConfig {
	readonly api: ProviderWireApi;
	readonly url: string;
	readonly model: string;
	readonly provider?: string;
	readonly headers?: Readonly<Record<string, string>>;
	readonly maxTokens?: number;
	readonly temperature?: number;
	readonly promptCacheKey?: string;
	readonly cacheRetention?: string;
}

/** Token counts the runtime reports; mirrors `TokenUsage` in the contracts crate. */
export interface RustTokenUsage {
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	readonly totalTokens: number;
}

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
	/** Runs holding a concurrency permit now, at most `maxConcurrency`; `activeRuns` also counts runs queued for one. */
	readonly runningRuns: number;
	/** The shell commands the runtime's own tools may run at once, across all runs. */
	readonly shellConcurrency: number;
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
	/**
	 * Delivers every `PoolEvent` JSON to `callback` in order without polling, then `null` once after shutdown or channel
	 * close. Owns the event stream once registered: do not mix with `nextEvent` or `drainEvents`.
	 */
	onEvent(callback: (line: string | null) => void): void;
	/**
	 * Diagnostic: the runtime calls the `echo` host port for `runId`; resolves a JSON string
	 * `{ chunkCount, chunks, result: { ok: true, payload } | { ok: false, error } }` (`chunks` only when `collectChunks`).
	 */
	probeHostCall(runId: string, payloadJson: string, collectChunks?: boolean | null): Promise<string>;
	/** Diagnostic: stops the `probeHostCall` of `runId` the way a cancelled run stops its calls. */
	cancelProbe(runId: string): void;
	/** Host calls waiting for a reply. */
	readonly pendingHostCalls: number;
	/** The cache ledger entry (`CacheFacts` JSON) of a live run; `null` for an unknown or finished run, or one with no reply yet. */
	cacheFacts(runId: string): string | null;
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

/** The codec of one session file: encodes entries as the file stores them, against what it already holds. */
export interface NapiSessionCodec {
	/** The line (without its newline) that stores the entry, given as JSON text. Nothing is remembered until `observe`. */
	line(entry: string): string;
	/** Remembers the entry the last `line` call encoded, now that its line is written; false when there is none. */
	observeLast(): boolean;
	/** Remembers a whole entry (JSON text) the file holds, so later lines can refer to it. */
	observe(entry: string): void;
}

/** The outcome of an append (`appendSessionText`): `ok`, else the message, the error code and the file's size afterwards. */
export interface AppendResult {
	ok: boolean;
	error?: string | null;
	code?: string | null;
	after?: number | null;
}

/** How an append is synced: once appends pause (`deferred`), before it returns (`flush`) or left to the system (`plain`). */
export type AppendMode = "deferred" | "flush" | "plain";

/** What the end of a file holds after a failed append of a line (`ownSessionTail`). */
export type OwnSessionTail = "foreign" | "fragment" | "landed" | "unterminated";

export interface RustCoreNapiAddon {
	version(): string;
	NapiSessionCodec: new () => NapiSessionCodec;
	/** Replaces the credential values session lines are redacted of. */
	setSessionSecretValues(values: string[]): void;
	appendSessionText(path: string, text: string, mode: AppendMode): AppendResult;
	/** Creates a file that must not exist yet with `text` as its content (owner-readable only), synced. */
	createSessionFile(path: string, text: string): AppendResult;
	/** What `[from, after)` of the file holds after a failed append of `line`. */
	ownSessionTail(path: string, from: number, after: number, line: string): OwnSessionTail;
	scheduleSessionSync(path: string): void;
	sessionSyncFailed(path: string): boolean;
	sessionSyncRecovered(path: string): void;
	/** Syncs every session file with appends not yet synced, on the calling thread. */
	syncPendingSessions(): void;
	FileGuardHandle: new (cwd: string) => FileGuardHandle;
	SqliteMuxHandle: new (path?: string | null) => SqliteMuxHandle;
	NapiPoolHandle: new (maxConcurrency?: number | null, shellConcurrency?: number | null) => NapiPoolHandle;
	listWorkspaceFiles(root: string, maxEntries?: number | null): Promise<string[]>;
	scanSessionFiles(dir: string, sinceMs?: number | null, limit?: number | null): Promise<FileEntry[]>;
	searchFilesLiteral(root: string, needle: string, maxHits?: number | null): Promise<SearchHit[]>;
	listProcessDescendants(rootPid: number): Promise<ProcessRow[]>;
	isProcessAlive(pid: number): boolean;
	/** The one cache rule: `CacheFacts` JSON and a clock (epoch ms) in, `CacheState` JSON out. */
	cacheState(factsJson: string, nowMs: number): string;
	/** One model policy decision: the plan of `kind` as JSON from its facts as JSON. Pure; throws on facts that do not fit. */
	modelPlan(kind: string, factsJson: string): string;
	/** One permission decision: a `GateQuestion` as JSON in, a `GateAnswer` as JSON out. Pure; throws on a question that does not fit. */
	gateDecide(questionJson: string): string;
	parseSessionJsonl(content: string): string[];
	countSessionEntries(content: string): number;
}

/** Why a prefix the provider cached no longer matches the next request; mirrors `PrefixMove` in `rpc.rs`. */
type RustPrefixMove = "model" | "key" | "compaction";

/**
 * What the runtime saw of one agent's prompt cache: the last request and what its reply reported. Saved with the
 * child's record and handed back to the runtime's rule (`cacheState` of the addon); mirrors `CacheFacts` in `rpc.rs`.
 */
export interface RustCacheFacts {
	readonly provider: string;
	readonly model: string;
	readonly cacheKey?: string;
	/** Lifetime of the history entry the last request wrote; absent when the catalog names none. */
	readonly lifetimeMs?: number;
	/** When the last request was made (epoch ms); 0 before the first reply. */
	readonly requestAtMs: number;
	readonly promptTokens: number;
	readonly cacheReadTokens: number;
	readonly cacheWriteTokens: number;
	/** Replies recorded across every run of the agent. */
	readonly requests: number;
	readonly reportedCache: boolean;
	readonly prefixMoved?: RustPrefixMove;
}

let cached: { addon: RustCoreNapiAddon | undefined } | undefined;

function addonPath(): string {
	return path.join(getPackageDir(), "..", "..", "target", "release", "octocode-core.node");
}

/** Load the in-process addon built by `yarn build:rust`; `undefined` when absent or unloadable. */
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

/** Thrown when the Rust runtime is needed and its addon is not built or cannot be loaded. */
export class RustRuntimeMissingError extends Error {
	constructor() {
		super(
			"The Rust runtime (target/release/octocode-core.node) is not built, so subagents cannot run. Build it with `yarn build:rust`.",
		);
		this.name = "RustRuntimeMissingError";
	}
}

/** The loaded addon; throws `RustRuntimeMissingError` when it is absent. */
export function requireRustCoreNapi(): RustCoreNapiAddon {
	const addon = loadRustCoreNapi();
	if (!addon) throw new RustRuntimeMissingError();
	return addon;
}
