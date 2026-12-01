import fs from "node:fs";
import type { AgentMessage } from "@octocodeai/octocode-agent-core";
import { canonicalPath } from "@octocodeai/octocode-common/canonical-path";
import { PRIVATE_FILE_MODE, privateDir } from "@octocodeai/octocode-common/file-mode";
import { getFileStamp } from "@octocodeai/octocode-common/paths";
import { createSessionHeader, generateId, getSessionFilePath } from "../../../core/session-manager/entries.ts";
import { loadSessionFile } from "../../../core/session-manager/file-reader.ts";
import { mirrorReplaced, sessionMirrorSettled } from "../../../core/session-manager/mirror.ts";
import { mirrorsSessionFile } from "../../../core/session-manager/mirror-scope.ts";
import { withSessionFileLock } from "../../../core/session-manager/shared-file.ts";
import { createSessionState, type SessionState } from "../../../core/session-manager/state.ts";
import { writeNewSessionFile } from "../../../core/session-manager/storage.ts";
import type {
	FileEntry,
	InputOrigin,
	SessionEntry,
	SessionInfoEntry,
	SessionMessageEntry,
	SessionNameSource,
} from "../../../core/session-manager/types.ts";
import { sharedTranscriptWriter } from "../../../storage/database.ts";
import type { Identity } from "../process/env.ts";
import { type ChildSession, childSession, childSessionFile } from "../process/session.ts";

/** Maximum concurrent end-of-run mirror syncs so 100 finishing runs never overflow `DB_WRITER_QUEUE_LIMIT` (256). */
const MAX_CONCURRENT_MIRROR_SYNCS = 8;
const MIRROR_DRAIN_WAIT_MS = 5_000;

let activeMirrorSyncs = 0;
const mirrorWaiters: Array<() => void> = [];

async function withMirrorSlot<T>(work: () => Promise<T>): Promise<T> {
	if (activeMirrorSyncs >= MAX_CONCURRENT_MIRROR_SYNCS) {
		await new Promise<void>((resolve) => {
			mirrorWaiters.push(resolve);
		});
	}
	activeMirrorSyncs += 1;
	try {
		return await work();
	} finally {
		activeMirrorSyncs -= 1;
		mirrorWaiters.shift()?.();
	}
}

export interface PooledSessionSinkOptions {
	readonly cwd: string;
	readonly identity: Pick<Identity, "id" | "sessionId" | "scratch" | "parentTranscript" | "goal">;
	/** Explicit session location override; defaults to `childSession(identity)`. */
	readonly session?: ChildSession;
	/**
	 * Whether `close()` syncs the completed transcript into `transcripts.db` (`mirrorReplaced`).
	 * Defaults to `mirrorsSessionFile(...)` so `.octocode/agent/tmp/` scratch runs stay lightweight unless requested,
	 * while explicit session folders coalesce to one bounded mirror write at settlement.
	 */
	readonly syncMirror?: boolean;
	/** Wait for the coalesced mirror write to settle before `close()` resolves (useful in tests). */
	readonly awaitMirrorOnClose?: boolean;
}

/**
 * Append-only child transcript writer for pooled subagents (`rust-pool` and `node-pool`).
 * Encodes every line through `SessionCodec` (`core/session-manager/codec.ts`) into `childSession(identity)`,
 * buffers lines per turn to minimize lock acquisitions, and coalesces any `transcripts.db` mirror update
 * to a single throttled write when the run closes.
 */
export class PooledSessionSink {
	readonly session: ChildSession;
	readonly sessionFile: string;
	readonly resumed: boolean;
	readonly #state: SessionState;
	readonly #encodedLines: string[] = [];
	readonly #pendingLines: string[] = [];
	readonly #syncMirror: boolean;
	readonly #awaitMirrorOnClose: boolean;
	#closed = false;

	constructor(options: PooledSessionSinkOptions) {
		const target = options.session ?? childSession(options.identity);
		this.session = target;
		privateDir(target.dir);
		this.#state = createSessionState(options.cwd, target.dir, true, false);
		this.#state.sessionId = target.id;

		const existing = childSessionFile(target, true);
		if (existing) {
			this.resumed = true;
			this.sessionFile = existing;
			this.#state.sessionFile = existing;
			const loaded = loadSessionFile(existing);
			this.#state.fileEntries = loaded.entries;
			this.#state.codec = loaded.codec;
			this.#state.byId = loaded.byId;
			this.#state.labelsById = loaded.labelsById;
			this.#state.labelTimestampsById = loaded.labelTimestampsById;
			this.#state.leafId = loaded.leafId;
			this.#state.fileSize = loaded.fileSize;
		} else {
			this.resumed = false;
			const timestamp = new Date().toISOString();
			const header = createSessionHeader(target.id, timestamp, options.cwd, options.identity.parentTranscript);
			const file = getSessionFilePath(target.dir, timestamp, target.id);
			const written = writeNewSessionFile(file, [header]);
			this.sessionFile = file;
			this.#state.sessionFile = file;
			this.#state.fileEntries = [header];
			this.#state.codec = written.codec;
			this.#state.fileSize = fs.statSync(file).size;
			this.#encodedLines.push(...written.lines);
			if (options.identity.goal) {
				this.appendSessionName(options.identity.goal, "goal");
				this.flush();
			}
		}

		const canonicalFile = canonicalPath(this.sessionFile);
		this.#syncMirror = options.syncMirror ?? mirrorsSessionFile(canonicalFile, this.#state);
		this.#awaitMirrorOnClose = options.awaitMirrorOnClose ?? false;
	}

	/** Current leaf entry id in the child's append-only conversation tree. */
	get leafId(): string | null {
		return this.#state.leafId;
	}

	/** Whole in-memory entries decoded/recorded in file order (header first). */
	get entries(): readonly FileEntry[] {
		return this.#state.fileEntries;
	}

	/** Append a model-visible or tool-result message entry, encoded through `SessionCodec`. */
	appendMessage(
		message: AgentMessage,
		options?: { origin?: InputOrigin; billing?: "plan" | "metered" },
	): SessionMessageEntry {
		const id = generateId(this.#state.byId);
		const entry: SessionMessageEntry = {
			type: "message",
			id,
			parentId: this.#state.leafId,
			timestamp: new Date().toISOString(),
			message,
			...(options?.origin ? { origin: options.origin } : {}),
			...(options?.billing ? { billing: options.billing } : {}),
		};
		this.appendEntry(entry);
		return entry;
	}

	/** Append a `session_info` display name entry (e.g. `source: "goal"` on spawn). */
	appendSessionName(name: string, source?: Exclude<SessionNameSource, "user">): SessionInfoEntry {
		const id = generateId(this.#state.byId);
		const entry: SessionInfoEntry = {
			type: "session_info",
			id,
			parentId: this.#state.leafId,
			timestamp: new Date().toISOString(),
			name,
			...(source ? { source } : {}),
		};
		this.appendEntry(entry);
		return entry;
	}

	/** Encode `entry` with `SessionCodec`, advance `leafId`, and stage its JSONL line for the next `flush()`. */
	appendEntry(entry: SessionEntry): void {
		if (this.#closed) throw new Error(`Cannot append to closed child session ${this.session.id}`);
		const line = this.#state.codec.line(entry);
		this.#state.codec.observe(entry);
		this.#state.fileEntries.push(entry);
		this.#state.byId.set(entry.id, entry);
		this.#state.leafId = entry.id;
		this.#pendingLines.push(line);
		if (!this.resumed) this.#encodedLines.push(line);
	}

	/** Flush buffered JSONL lines to disk under `withSessionFileLock`. */
	flush(): void {
		if (this.#pendingLines.length === 0) return;
		const chunk = `${this.#pendingLines.join("\n")}\n`;
		this.#pendingLines.length = 0;
		withSessionFileLock(this.sessionFile, () => {
			fs.appendFileSync(this.sessionFile, chunk, { mode: PRIVATE_FILE_MODE });
			this.#state.fileSize = fs.statSync(this.sessionFile).size;
		});
	}

	/**
	 * Flush any buffered lines and, when `syncMirror` is enabled, submit a single coalesced `mirrorReplaced`
	 * write throttled through `MAX_CONCURRENT_MIRROR_SYNCS` so large waves never overflow `sharedTranscriptWriter`.
	 */
	async close(): Promise<void> {
		if (this.#closed) return;
		this.#closed = true;
		this.flush();
		if (!this.#syncMirror) return;
		await withMirrorSlot(async () => {
			const writer = sharedTranscriptWriter();
			if (!writer.canAccept()) await writer.drain(MIRROR_DRAIN_WAIT_MS);
			const stamp = getFileStamp(this.sessionFile);
			const lines =
				!this.resumed && this.#encodedLines.length === this.#state.fileEntries.length ? this.#encodedLines : undefined;
			mirrorReplaced(this.#state, this.sessionFile, stamp, lines);
			if (this.#awaitMirrorOnClose) await sessionMirrorSettled(MIRROR_DRAIN_WAIT_MS);
		});
	}
}
