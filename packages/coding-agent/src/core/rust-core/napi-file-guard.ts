/** A change the file tool makes to one file. */
export type FileMutationMode = "edit" | "write" | "delete";

/** An inclusive, 1-based range of lines; `last` absent or `Infinity` when it ran to the end of the file. */
export interface GuardLineRange {
	readonly first: number;
	readonly last?: number;
}

/** A digest and byte size the caller already knows. */
export interface GuardKnownContent {
	readonly sha256: string;
	readonly size: number;
}

/** The reader the guard's refusals name: `bash`, or an MCP server's reader tool. */
export interface GuardReader {
	readonly name: string;
	readonly mcp: boolean;
}

/** What the guard found by stat alone; mirrors `Inspection` in `octocode-core-policy` `file_guard.rs`. */
export interface GuardInspection {
	readonly refusal?: string;
	/** The file's stat now; absent when it does not exist. */
	readonly current?: {
		readonly mtimeMs: number;
		readonly ctimeMs: number;
		readonly size: number;
		readonly ino: number;
		readonly mode: number;
	};
	/** The digest the file's bytes must still have, if known. */
	readonly expected?: string;
	/** A write only: the lines the reads showed, when they did not show the whole file. */
	readonly lines?: readonly GuardLineRange[];
	/** An edit only: the file changed since the read, so each oldText is checked against its content. */
	readonly stale?: true;
	/** An edit (with `stale`) or a delete only: the context does not show the file. */
	readonly unread?: true;
	/** Who last changed the file, as a sentence with a leading space. */
	readonly by?: string;
}

/** One agent session's file guard (`crates/octocode-core-napi/src/file_guard.rs`). */
export interface FileGuardHandle {
	setReader(reader: GuardReader): void;
	record(file: string, known?: GuardKnownContent, partial?: boolean, lines?: GuardLineRange): void;
	/** After the file tool's own edit; `before` and `after` link it into the line map anchored edits follow. */
	edited(file: string, known?: GuardKnownContent, lineDelta?: number, before?: Buffer, after?: string): void;
	stale(file: string): void;
	forget(file: string): void;
	restore(inContext: { file: string; at: number; partial?: boolean; lines?: readonly GuardLineRange[] }[]): void;
	wholeReadDigest(file: string): string | null | undefined;
	ownLine(file: string, digest: string, line: number): number | null | undefined;
	/** `reserved`: another agent's reservation refusal, which wins; `modifiedBy` is asked only when the file moved. */
	inspect(
		file: string,
		mode: FileMutationMode,
		display: string,
		reserved?: string,
		modifiedBy?: () => string | undefined,
	): GuardInspection;
	check(
		file: string,
		mode: FileMutationMode,
		display: string,
		reserved?: string,
		modifiedBy?: () => string | undefined,
	): string | null | undefined;
}
