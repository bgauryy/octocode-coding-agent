import type { FileGuardHandle, FileMutationMode, GuardInspection, GuardReader } from "./napi-file-guard.ts";
import type { ApplicationProjection } from "./napi-projection-types.ts";

/** The model endpoint of a run; mirrors `ModelEndpointConfig` in the contracts crate. */
export interface RustModelEndpointConfig {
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

/** One pool event with its routing keys beside the JSON line. */
export interface NapiRoutedFrame {
	/** The run the event belongs to; absent for events that name no run (`pong`, `host_cancel`). */
	runId?: string | null;
	/** The wire `type` of the event. */
	frameType: string;
	line: string;
}

export interface NapiPoolHandle {
	readonly maxConcurrency: number;
	readonly activeRuns: number;
	/** Runs holding a concurrency permit now, at most `maxConcurrency`; `activeRuns` also counts runs queued for one. */
	readonly runningRuns: number;
	/** The shell commands the runtime's own tools may run at once, across all runs. */
	readonly shellConcurrency: number;
	/** Children that may wait for a permit beyond those running; the next one settles `overloaded`. */
	readonly maxPending: number;
	/** Children admitted and not settled, running or pending; the main session's run is not counted. */
	readonly admittedChildren: number;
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
	 * Delivers `PoolEvent` JSON strings in batches (up to 64 per wakeup) in order without polling, then `null` once
	 * after shutdown or channel close. Shares the single callback slot with `onEvent`.
	 */
	onEvents?(callback: (lines: string[] | null) => void): void;
	/**
	 * Like `onEvents`, but each event carries its `runId` and wire `type` beside the JSON `line`, so a frame whose run has
	 * no owner is dropped without parsing. Shares the single callback slot with `onEvent`.
	 */
	onEventsRouted?(callback: (frames: NapiRoutedFrame[] | null) => void): void;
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
/** One event the Rust SSE decoder dispatched (`crates/octocode-core-napi/src/sse_decoder.rs`). */
interface NapiSseEvent {
	event?: string | null;
	data: string;
	id?: string | null;
	retry?: number | null;
}

/** An incremental decoder of one event stream; `push` throws once the held text passes 16 MiB. */
interface NapiSseDecoder {
	push(chunk: Uint8Array): NapiSseEvent[];
	finish(): NapiSseEvent | null;
}

export interface NapiSessionCodec {
	/** The line (without its newline) that stores the entry, given as JSON text. Nothing is remembered until `observe`. */
	line(entry: string): string;
	/** Remembers the entry the last `line` call encoded, now that its line is written; false when there is none. */
	observeLast(): boolean;
	/** Remembers a whole entry (JSON text) the file holds, so later lines can refer to it. */
	observe(entry: string): void;
}

/** What one piece of a redacted stream made of its held text (`secretStreamPush`). */
interface SecretStreamPush {
	released?: string | null;
	pending: string;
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

/**
 * The facts of a bash command line the Rust parser answers (`shellParse`): `syntax` (a `BashSyntax`), `commands`
 * (`ParsedShell` or null when the parse failed), `mutation` (`ShellMutation`), `reservationTargets` (string[]),
 * `readOnly`, `clearable`, `plainReader`, `followableCd` (boolean), `withoutHeredocBodies`, `joiningCd`, `expandHome`
 * (string), `gitLandings` (`GitLanding[]`), `catastrophic` and `roleExecChange` (string or null).
 */
export type ShellParseKind =
	| "syntax"
	| "commands"
	| "mutation"
	| "reservationTargets"
	| "readOnly"
	| "clearable"
	| "plainReader"
	| "withoutHeredocBodies"
	| "gitLandings"
	| "catastrophic"
	| "expandHome"
	| "followableCd"
	| "joiningCd"
	| "roleExecChange";

/** The input of one `shellParse` request: the command (for `expandHome` the target, for `followableCd` the operand). */
export interface ShellParseInput {
	command: string;
	/** `readOnly`, `clearable`: judge it as a PowerShell line. */
	powershell?: boolean;
	/** `catastrophic`: the folder it runs in; absent, no workspace or folder is known. */
	cwd?: string;
	/** `catastrophic`, `expandHome`: the home folder, with `/` separators. */
	home?: string;
	/** `catastrophic`: this process's own isolated worktree. */
	own?: string;
	/**
	 * `mutation`, `gitLandings`: the environment the line runs in (the variable names set, and whether `CDPATH` is set);
	 * absent, this process's own.
	 */
	env?: { names: string[]; cdPath: boolean };
}

/** What an `rm` may not take: the home folder, the session's workspace, and the agent's own worktree, which it may clear. */
export interface RmGuardFacts {
	readonly home: string;
	readonly workspace?: string;
	readonly ownWorktree?: string;
}

export interface RustCoreNapiAddon {
	/**
	 * Why a recursive `rm` with these words is refused (`crates/octocode-core-napi/src/rm_guard.rs`); null when it may run.
	 * `operand` is absent when the words together are all the visible entries of `root`.
	 */
	rmRefusal(operands: readonly Buffer[], facts: RmGuardFacts): { operand?: number | null; root: string } | null;
	version(): string;
	/** `onDisk` keeps display assets in files of a private temporary folder instead of memory. */
	ApplicationProjection: new (sessionId: string, epoch: string, onDisk: boolean) => ApplicationProjection;
	NapiSessionCodec: new () => NapiSessionCodec;
	NapiSseDecoder: new () => NapiSseDecoder;
	/** Replaces the credential values session lines are redacted of. */
	setSessionSecretValues(values: string[]): void;
	/** An entry (JSON text) with credentials removed by the rules the session writer applies. */
	redactSessionEntry(entry: string): string;
	/** JSON text with credentials removed from every string it holds, nothing exempt (evidence shown to a client). */
	redactJsonValue(json: string): string;
	/** `redactJsonValue` for a value that crosses as an object; refuses (`InvalidArg`) what JSON text can hold but an object cannot. Absent in an addon built before it. */
	redactValue?(value: unknown): unknown;
	/** `redactSessionEntry` for an entry that crosses as an object; refuses like `redactValue`. */
	redactEntryValue?(entry: unknown): unknown;
	/**
	 * `pending` followed by `piece`, redacted as a stream: the text that became stable (absent once the held text
	 * passed `limit` UTF-16 units) and the text still held back.
	 */
	secretStreamPush(pending: string, piece: string, limit: number): SecretStreamPush;
	/** The held text of a stream, redacted, when no more text follows. */
	secretStreamFlush(pending: string): string;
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
	FileGuardHandle: new () => FileGuardHandle;
	/** The content check of bytes read for a change (`data`, digest `checked`) against the guard's inspection. */
	fileJudgeChange(
		display: string,
		mode: FileMutationMode,
		inspection: GuardInspection,
		reader: GuardReader,
		data?: Buffer,
		checked?: string | null,
	): { changed: boolean; refusal?: string | null };
	/** Why an edit's anchors no longer fit `content`; nothing when each still matches. */
	fileLostAnchor(
		display: string,
		edits: readonly { oldText: string; replaceAll?: boolean }[],
		content: string,
		reader: GuardReader,
		by?: string,
		unread?: boolean,
	): string | null | undefined;
	fileStaleRefusal(display: string, reader: GuardReader, by?: string): string;
	/** The edit engine (`crates/octocode-core-napi/src/edit_engine.rs`): the edits applied, or the refusal in `error`. */
	fileApplyEdits(
		content: string,
		edits: readonly { oldText: string; newText: string; replaceAll?: boolean }[],
		path: string,
	): {
		newContent?: string | null;
		replacements?: { editIndex: number; matchIndex: number; matchLength: number; newText: string }[] | null;
		error?: string | null;
	};
	fileApplyToOriginal(
		original: string,
		replacements: readonly { editIndex: number; matchIndex: number; matchLength: number; newText: string }[],
	): string;
	/**
	 * Line diff of `before` to `after` as runs (a removed run before the added run replacing it), `null` past
	 * `maxEdits` line edits. Absent in an addon built before it.
	 */
	fileDiffLines?(
		before: string,
		after: string,
		maxEdits?: number,
	): { value: string; count: number; added: boolean; removed: boolean }[] | null;
	fileFindAllOccurrences(content: string, oldText: string): number[];
	NapiPoolHandle: new (
		maxConcurrency?: number | null,
		shellConcurrency?: number | null,
		maxPending?: number | null,
	) => NapiPoolHandle;
	listWorkspaceFiles(root: string, maxEntries?: number | null): Promise<string[]>;
	scanSessionFiles(dir: string, sinceMs?: number | null, limit?: number | null): Promise<FileEntry[]>;
	searchFilesLiteral(root: string, needle: string, maxHits?: number | null): Promise<SearchHit[]>;
	listProcessDescendants(rootPid: number): Promise<ProcessRow[]>;
	/** Size (after EXIF orientation) and format of an image; `null` when the bytes are no supported image (`image_ops.rs`). */
	imageProbe(bytes: Uint8Array): Promise<ImageProbe | null>;
	/** `imageProbe` on the calling thread. */
	imageProbeSync(bytes: Uint8Array): ImageProbe | null;
	/**
	 * Orients an image and, when it exceeds the limits, shrinks it (Lanczos3, the smallest PNG or JPEG that fits, then
	 * smaller sizes); `null` when the bytes are no image or nothing fits `maxBytes` of base64.
	 */
	imageFit(bytes: Uint8Array, limits: ImageFitLimits): Promise<FittedImage | null>;
	/** An image as PNG with its EXIF orientation applied; `null` when the bytes are no supported image. */
	imageToPng(bytes: Uint8Array): Promise<Uint8Array | null>;
	/** `imageToPng` on the calling thread, for the terminal's synchronous image transcoder. */
	imageToPngSync(bytes: Uint8Array): Uint8Array | null;
	isProcessAlive(pid: number): boolean;
	/** The one cache rule: `CacheFacts` JSON and a clock (epoch ms) in, `CacheState` JSON out. */
	cacheState(factsJson: string, nowMs: number): string;
	/** One model policy decision: the plan of `kind` as JSON from its facts as JSON. Pure; throws on facts that do not fit. */
	modelPlan(kind: string, factsJson: string): string;
	/** One permission decision: a `GateQuestion` as JSON in, a `GateAnswer` as JSON out. Pure; throws on a question that does not fit. */
	gateDecide(questionJson: string): string;
	/** The change-notice rule: `ChangeNoticeFacts` JSON in, `ChangeNoticePlan` JSON out. Pure; throws on facts that do not fit. */
	changeNoticePlan(factsJson: string): string;
	taskCallbackPlan(factsJson: string): string;
	teamRouteScope(factsJson: string): string;
	/**
	 * One fact of the bash parse (`ShellParseKind`): a `ShellParseInput` as JSON in, the kind's answer as JSON out
	 * (`permission/shell/native.ts` types each). Pure; throws on an unknown kind or input that does not fit.
	 */
	shellParse(kind: ShellParseKind, inputJson: string): string;
	/** Native directory watcher of a session root: filters and settles in Rust, calls back once per batch with a JSON array of `{path, exists, atMs}`. */
	DirWatch: new (
		root: string,
		settleMs: number,
		callback: (events: string) => void,
	) => {
		watch(dir: string, recursive: boolean): void;
		unwatch(dir: string): void;
		setHeld(files: string[]): void;
		stop(): void;
	};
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

/** Mirrors `ImageProbe` in `image_ops.rs`. */
interface ImageProbe {
	readonly width: number;
	readonly height: number;
	readonly format: "png" | "jpeg" | "gif" | "webp" | "bmp";
}

/** Mirrors `ImageFitLimits` in `image_ops.rs`; `maxBytes` bounds the base64 text. */
interface ImageFitLimits {
	readonly maxWidth: number;
	readonly maxHeight: number;
	readonly maxBytes: number;
	readonly jpegQuality: number;
}

/** Mirrors `FittedImage` in `image_ops.rs`; `data` is absent when the input already met every limit. */
interface FittedImage {
	readonly data?: Uint8Array | null;
	readonly mimeType?: string | null;
	readonly originalWidth: number;
	readonly originalHeight: number;
	readonly width: number;
	readonly height: number;
}
