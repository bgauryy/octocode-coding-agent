/**
 * The file tool's read-before-write guard, run in Rust (`octocode-core-policy` `file_guard.rs`, through the addon). This
 * binding holds one guard per agent session and supplies the team's two services as callbacks: `reservedBy` (another
 * agent's reservation, which refuses first) and `modifiedBy` (who last changed a file, for a changed-on-disk refusal).
 */
import {
	type FileGuardHandle,
	type FileMutationMode,
	type GuardInspection,
	type GuardKnownContent,
	type GuardLineRange,
	requireRustCoreNapi,
} from "../../../core/rust-core/napi-bridge.ts";
import type { LineRange } from "../coverage.ts";

export { returnedContent } from "./returned-content.ts";

/** What this tool's last write put on disk: the digest and size, and the line count. */
export interface WrittenContent extends GuardKnownContent {
	lines: number;
}

/** The tool a refusal tells the model to read with, and how to ask that tool for a line range. */
export interface Reader {
	name: string;
	/** An MCP server's reader; refusals name lines rather than its arguments. */
	mcp: boolean;
	range(from: number, to: number): string;
}

/**
 * An MCP server's file reader (the full tool name, `mcp__<server>__<tool>`), named while the research server that holds
 * it is connected. Its argument syntax is the server's own, so refusals name lines, not arguments.
 */
export function mcpReader(tool: string): Reader {
	return { name: tool, mcp: true, range: (from, to) => `lines ${from}-${to}` };
}

/**
 * The default reader, and the one while no MCP reader is connected: `bash`. Its reads of a file count when they are a
 * plain `cat`, `head`, `tail -n +N` or `sed -n 'A,Bp'` (`files/bash-reads`), as they do beside an MCP reader.
 */
export const BASH_READER: Reader = {
	name: "bash",
	mcp: false,
	range: (from, to) => `sed -n '${from},${to}p' <file>`,
};

const wire = (reader: Reader) => ({ name: reader.name, mcp: reader.mcp });

/** What `FileGuard.inspect` found, by stat alone; `lines` as `[first, last]`, `last` `Infinity` for the end. */
export type Inspection = Omit<GuardInspection, "lines"> & { readonly lines?: readonly LineRange[] };

const toWire = ([first, last]: LineRange): GuardLineRange => (Number.isFinite(last) ? { first, last } : { first });
const fromWire = ({ first, last }: GuardLineRange): LineRange => [first, last ?? Infinity];

function inspectionIn(found: GuardInspection): Inspection {
	return found.lines ? { ...found, lines: found.lines.map(fromWire) } : (found as Inspection);
}

/** Why an edit's anchors no longer fit `content`: the first oldText gone or matching more than once; else undefined. */
export function lostAnchor(
	display: string,
	edits: ReadonlyArray<{ oldText: string; replaceAll?: boolean }>,
	content: string,
	reader: Reader,
	by = "",
	unread = false,
): string | undefined {
	const edit = edits.map(({ oldText, replaceAll }) => ({ oldText, ...(replaceAll ? { replaceAll } : {}) }));
	return requireRustCoreNapi().fileLostAnchor(display, edit, content, wire(reader), by, unread) ?? undefined;
}

/** The refusal of a write or delete over bytes that changed since the read. */
export function staleRefusal(display: string, reader: Reader, by = ""): string {
	return requireRustCoreNapi().fileStaleRefusal(display, wire(reader), by);
}

/**
 * What the bytes about to change (`data`, digest `checked`) say against `inspection`: `changed` when they differ from
 * what the read saw, and the refusal of the change if any.
 */
export function judgeChange(
	display: string,
	mode: FileMutationMode,
	inspection: Inspection,
	data: Buffer | undefined,
	checked: string | null,
	reader: Reader,
): { changed: boolean; refusal?: string } {
	const sent: GuardInspection = inspection.lines
		? { ...inspection, lines: inspection.lines.map(toWire) }
		: (inspection as GuardInspection);
	const judged = requireRustCoreNapi().fileJudgeChange(display, mode, sent, wire(reader), data, checked);
	return judged.refusal ? { changed: judged.changed, refusal: judged.refusal } : { changed: judged.changed };
}

export class FileGuard {
	readonly #handle: FileGuardHandle;
	#reader: Reader = BASH_READER;
	/** Set by the team layer: why another agent's reservation forbids changing `file`, if it does. */
	reservedBy: ((file: string) => string | undefined) | undefined;
	/** Set by the team layer: who last changed `file` (a sentence), from the team's change log, if it can say. */
	modifiedBy: ((file: string) => string | undefined) | undefined;

	constructor() {
		this.#handle = new (requireRustCoreNapi().FileGuardHandle)();
	}

	/** The reader refusals name: the session switches it to `mcpReader(...)` while the research server's reader is connected. */
	get reader(): Reader {
		return this.#reader;
	}

	set reader(reader: Reader) {
		this.#reader = reader;
		this.#handle.setReader(wire(reader));
	}

	/** A digest only when the current context contains a complete read of this source. */
	wholeReadDigest(file: string): string | undefined {
		return this.#handle.wholeReadDigest(file) ?? undefined;
	}

	/** Where `line` of the version `digest` is now, through this tool's own edits since; undefined when not in the chain or replaced. */
	ownLine(file: string, digest: string, line: number): number | undefined {
		return this.#handle.ownLine(file, digest, line) ?? undefined;
	}

	/**
	 * Remember the file as read now. `known`: its content digest when the caller has it. `partial`: the read showed a
	 * range or a cut view (`lines`, when known), so a write needs the reads to cover every line.
	 */
	record(file: string, known?: GuardKnownContent, partial = false, lines?: LineRange): void {
		this.#handle.record(file, known && { sha256: known.sha256, size: known.size }, partial, lines && toWire(lines));
	}

	/**
	 * Record the file after this tool's own edit. `lineDelta`: how the line count moved; `before` (the bytes changed)
	 * and `after` (the text written) link the edit into the line map anchored edits follow.
	 */
	edited(
		file: string,
		known: GuardKnownContent | undefined,
		lineDelta: number | undefined,
		before?: Buffer,
		after?: string,
	): void {
		this.#handle.edited(file, known && { sha256: known.sha256, size: known.size }, lineDelta, before, after);
	}

	/** The file's bytes changed after the read the guard records: a write or delete needs a fresh read. */
	stale(file: string): void {
		this.#handle.stale(file);
	}

	/** Forget one file, e.g. after /rewind replaced it: the model must read it again before writing it. */
	forget(file: string): void {
		this.#handle.forget(file);
	}

	/**
	 * Rebuild the memory from what the context shows now (see `contextReads`), after a session start, compaction or
	 * branch switch: a read no longer in view must be repeated; one in view counts unless the file changed after it.
	 */
	restore(inContext: Iterable<{ file: string; at: number; partial?: boolean; lines?: readonly LineRange[] }>): void {
		this.#handle.restore(
			Array.from(inContext, ({ file, at, partial, lines }) => ({
				file,
				at,
				...(partial ? { partial } : {}),
				...(lines ? { lines: lines.map(toWire) } : {}),
			})),
		);
	}

	/** The refusal of a change to `file`, if any (`inspect`, then the content check over its bytes now). */
	check(file: string, mode: FileMutationMode, display: string): string | undefined {
		return this.#handle.check(file, mode, display, this.reservedBy?.(file), this.#modifier(file)) ?? undefined;
	}

	/** Like `check`, by stat alone: also the current stat and the digest the caller's read of the bytes must match. */
	inspect(file: string, mode: FileMutationMode, display: string): Inspection {
		return inspectionIn(this.#handle.inspect(file, mode, display, this.reservedBy?.(file), this.#modifier(file)));
	}

	/** What names the file's last changer in a changed-on-disk refusal: a sentence with a leading space, or nothing. */
	modifierNote(file: string): string {
		const text = this.#modifier(file)();
		return text ? ` ${text}` : "";
	}

	#modifier(file: string): () => string | undefined {
		return () => {
			try {
				return this.modifiedBy?.(file);
			} catch {
				// A change log that cannot say names no one.
				return undefined;
			}
		};
	}
}
