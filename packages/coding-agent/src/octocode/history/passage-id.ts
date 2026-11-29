import path from "node:path";
import type { HistorySession } from "./transcripts.ts";

/**
 * The id of a ranked archive passage that has no message anchor (a record file, or a segment that did not persist entry
 * ids): `passage:<session>/<file name>/<first line>`, parts percent-encoded. `archive get` opens the file at that line,
 * so the id resolves only inside the caller's history scope.
 */

/** Lines of context a read of a passage starts before its first line. */
export const PASSAGE_CONTEXT_LINES = 2;

export interface PassageId {
	sessionId: string;
	/** A file name inside the session's archive folder. */
	name: string;
	/** The 1-based first line of the passage. */
	line: number;
}

export const formatPassageId = ({ sessionId, name, line }: PassageId): string =>
	`passage:${encodeURIComponent(sessionId)}/${encodeURIComponent(name)}/${line}`;

/** The passage `id` names, or undefined when it is not a well-formed passage id. */
export function parsePassageId(id: string): PassageId | undefined {
	if (!id.startsWith("passage:")) return undefined;
	try {
		const [sessionId, name, line, ...rest] = id.slice(8).split("/").map(decodeURIComponent);
		if (!sessionId || !name || rest.length > 0 || !/^[1-9]\d*$/.test(line ?? "")) return undefined;
		if (name !== path.basename(name) || name === "." || name === "..") return undefined;
		return { sessionId, name, line: Number(line) };
	} catch {
		return undefined;
	}
}

/** The file and the line a read of `id` starts at, within `sessions`; throws when the passage is not in scope. */
export function resolvePassageId(
	id: string,
	sessions: ReadonlyArray<Pick<HistorySession, "id" | "folder">>,
): { file: string; line: number } {
	const passage = parsePassageId(id);
	if (!passage) throw new Error("A passage id looks like passage:<session>/<file>/<line> (copy it from a search hit).");
	const session = sessions.find((row) => row.id === passage.sessionId);
	if (!session) throw new Error(`The passage's session ${passage.sessionId} is not in this history scope.`);
	return {
		file: path.join(session.folder, passage.name),
		line: Math.max(1, passage.line - PASSAGE_CONTEXT_LINES),
	};
}
