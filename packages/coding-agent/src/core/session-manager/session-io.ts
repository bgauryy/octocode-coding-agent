import {
	requireRustCoreNapi,
	type AppendMode,
	type AppendResult,
	type OwnSessionTail,
} from "../rust-core/napi-bridge.ts";

/**
 * Writing session files is the Rust runtime's: it appends, syncs to the drive off the calling thread once appends pause,
 * and tells what a failed append left at the end of the file (`crates/octocode-core-session/src/append.rs`). This module
 * is the TypeScript side's only way to the file: the session manager keeps the session's state and calls it.
 */

/** A write that failed: the error's code (`ENOSPC`, `EIO`, ...) and the file's size afterwards, when it could be read. */
export class SessionWriteError extends Error {
	readonly code: string;
	readonly after: number | undefined;
	constructor(result: AppendResult) {
		super(result.error ?? "session write failed");
		this.name = "SessionWriteError";
		this.code = result.code ?? "EIO";
		this.after = result.after ?? undefined;
	}
}

let exitWatched = false;
/** A process that exits syncs what is still unsynced. */
function watchExit(): void {
	if (exitWatched) return;
	exitWatched = true;
	process.once("exit", syncPendingSessions);
}

/** Appends `text` to `file`; throws `SessionWriteError` when the write or its flush fails. */
export function appendSessionText(file: string, text: string, mode: AppendMode): void {
	const result = requireRustCoreNapi().appendSessionText(file, text, mode);
	if (mode === "deferred") watchExit();
	if (!result.ok) throw new SessionWriteError(result);
}

/** Creates `file`, which must not exist yet, with `text` as its content (readable by its owner only), synced. */
export function createSessionFile(file: string, text: string): void {
	const result = requireRustCoreNapi().createSessionFile(file, text);
	if (!result.ok) throw new SessionWriteError(result);
}

/** What `[from, after)` of `file` holds after a failed append of `line`. */
export function ownSessionTail(file: string, from: number, after: number, line: string): OwnSessionTail {
	return requireRustCoreNapi().ownSessionTail(file, from, after, line);
}

/** Ask for `file` to be synced once appends to it pause. Returns at once; never throws. */
export function scheduleSessionSync(file: string): void {
	requireRustCoreNapi().scheduleSessionSync(file);
	watchExit();
}

/** Whether the last deferred sync of `file` failed: its next append flushes synchronously to surface the error. */
export const sessionSyncFailed = (file: string): boolean => requireRustCoreNapi().sessionSyncFailed(file);

/** A synchronous flush of `file` succeeded: deferred syncs may be used again. */
export function sessionSyncRecovered(file: string): void {
	requireRustCoreNapi().sessionSyncRecovered(file);
}

/** Sync now, on this thread, every file with appends not yet synced. For the moment the process exits; never throws. */
export function syncPendingSessions(): void {
	requireRustCoreNapi().syncPendingSessions();
}
