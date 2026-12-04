import { existsSync } from "node:fs";
import { appendSessionText, ownSessionTail } from "./session-io.ts";
import { forkHint, withSessionFileLock } from "./shared-file.ts";
import type { FailedWrite, SessionState } from "./state.ts";

/**
 * Getting a session writable again after a failed write, without removing a byte. A full disk or an I/O error is not a
 * verdict on the file: once a later write can reach it, the session goes on. A process that tore the tail itself knows
 * exactly what it was writing: a record that landed whole (only its newline or flush missing) is kept as written, and a
 * fragment is left to the next write, which seals and names it as it does part of a record any stopped writer left
 * (`session-tail.ts`). A file whose contents were refused (it shrank, or holds a record that cannot be placed) stays
 * refused.
 */

/** With the session lock held: end what this state's failed append left, when the bytes past `from` are provably that. */
function sealOwnTail(state: SessionState, file: string, failed: FailedWrite): void {
	if (failed.line === undefined || failed.from === undefined) return;
	// Still under the lock the failure held: any change since is another writer's, so that tail is not provably ours.
	if (failed.after === undefined) return;
	const tail = ownSessionTail(file, failed.from, failed.after, failed.line);
	if (tail === "foreign") return;
	if (tail === "fragment") {
		// A fragment: the next write seals it and names it, as it does any writer's (`session-tail.ts`), and its merge
		// reads from here, stepping over the sealed line. The entry stays held, or rolled back, as the failure left it.
		state.fileSize = failed.from;
		return;
	}
	// Only the newline, or nothing, was missing: the record itself landed, and only its flush failed.
	const sealed = tail === "unterminated";
	if (sealed) appendSessionText(file, "\n", "flush");
	const held = failed.entry ? state.unwritten.indexOf(failed.entry) : -1;
	if (held >= 0) state.unwritten.splice(held, 1);
	// A landed record that was rolled back comes back through the next merge, like any record this state has not seen.
	state.fileSize = held < 0 ? failed.from : failed.after + (sealed ? 1 : 0);
}

/**
 * Before a write: throws the failure that blocks writes unless it can be lifted. A failed attempt to seal, or a first
 * write that left a partial file behind, leaves the block as it was.
 */
export function liftWriteBlock(state: SessionState): void {
	const blocked = state.persistenceFailure;
	if (!blocked) return;
	const { failedWrite: failed, sessionFile: file } = state;
	if (!failed || !file) throw blocked;
	if (!state.flushed && existsSync(file)) throw blocked;
	try {
		if (state.flushed) withSessionFileLock(file, () => sealOwnTail(state, file, failed));
	} catch {
		throw blocked;
	}
	state.failedWrite = undefined;
	state.persistenceFailure = undefined;
}

/** The failure that blocks writes after `error`, which is recorded as liftable when it came from the file system. */
export function blockWrites(state: SessionState, error: unknown): Error {
	const code = (error as { code?: unknown } | null)?.code;
	if (!state.failedWrite && typeof code === "string") state.failedWrite = { from: state.fileSize };
	const cause = String(error);
	const hint = state.sessionFile && !cause.includes("--fork") ? ` ${forkHint(state.sessionFile)}` : "";
	const next = state.failedWrite ? "The next write tries again." : "Further writes are blocked.";
	state.persistenceFailure = new Error(`Session persistence failed: ${cause}. ${next}${hint}`, { cause: error });
	return state.persistenceFailure;
}
