import { AgentToolExecutionError } from "@octocodeai/octocode-agent-core";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { visibleControls } from "@octocodeai/octocode-common/sanitize";
import { contentText, textResult } from "./util.ts";

/** What a tool entry returns: its content, and details a caller may read. */
export type EntryResult = { content: unknown; details?: unknown; unchanged?: boolean };
export type BatchResult = ReturnType<typeof textResult>;
export type EntryOutcome = { ok: boolean; text: string; unchanged?: boolean };

export interface BatchOutcome {
	index: number;
	status: "applied" | "refused" | "unknown" | "unchanged";
	text: string;
}

interface BatchAbortReceipt {
	status: "aborted";
	/** The batch that was cut short: a backlog `add` or `edit`, or another tool's write batch. */
	operation: string;
	requested: number;
	applied: number;
	unchanged?: number;
	refused: number;
	uncertain: number;
	notAttempted: number;
	outcomes: BatchOutcome[];
}

/** Committed entries cannot be rolled back by cancelling the remaining batch. Preserve their receipt for the loop. */
export class BatchAbortedError extends AgentToolExecutionError<BatchAbortReceipt> {
	constructor(operation: string, requested: number, outcomes: BatchOutcome[]) {
		const count = (status: BatchOutcome["status"]) => outcomes.filter((row) => row.status === status).length;
		const unchanged = count("unchanged");
		const details: BatchAbortReceipt = {
			status: "aborted",
			operation,
			requested,
			outcomes,
			applied: count("applied"),
			...(unchanged && { unchanged }),
			refused: count("refused"),
			uncertain: count("unknown"),
			notAttempted: requested - outcomes.length,
		};
		const text = [
			`Cancelled ${operation} batch: ${details.applied} applied;${unchanged ? ` ${unchanged} unchanged;` : ""} ${details.refused} refused; ${details.uncertain} uncertain; ${details.notAttempted} not attempted.`,
			...outcomes.map((row) => `${row.index + 1}. ${row.text}`),
			"Earlier applied entries remain committed. Inspect the listed items before retrying; an uncertain entry may already have applied.",
		].join("\n");
		super(text, { content: [{ type: "text", text }], details, isError: true });
		this.name = "AbortError";
	}
}

/** Runs one entry: its reply text, or a refusal row labelled `label`. A cancel propagates. */
export async function attemptWrite(
	label: string,
	run: () => EntryResult | Promise<EntryResult>,
	signal?: AbortSignal,
): Promise<EntryOutcome> {
	try {
		signal?.throwIfAborted();
		const result = await run();
		return { ok: true, text: contentText(result.content), ...(result.unchanged && { unchanged: true }) };
	} catch (error) {
		signal?.throwIfAborted();
		return { ok: false, text: `${visibleControls(label)}: refused - ${errorMessage(error)}` };
	}
}

/**
 * Runs one entry of a batch and appends its row. A cancel after an entry started or applied throws `BatchAbortedError`
 * with what applied so far; a cancel before anything started propagates as is.
 */
export async function appendWrite(
	rows: EntryOutcome[],
	operation: string,
	requested: number,
	label: string,
	run: () => EntryResult | Promise<EntryResult>,
	signal?: AbortSignal,
): Promise<void> {
	let started = false;
	try {
		rows.push(
			await attemptWrite(
				label,
				() => {
					started = true;
					return run();
				},
				signal,
			),
		);
	} catch (error) {
		if (!signal?.aborted || (!rows.length && !started)) throw error;
		const outcomes: BatchOutcome[] = rows.map((row, index) => ({
			index,
			status: row.unchanged ? "unchanged" : row.ok ? "applied" : "refused",
			text: row.text,
		}));
		if (started)
			outcomes.push({
				index: rows.length,
				status: "unknown",
				text: `${visibleControls(label)}: outcome unknown; inspect stored state before retrying.`,
			});
		throw new BatchAbortedError(operation, requested, outcomes);
	}
}

/** The head line and one line per entry. When every entry was refused nothing changed: that is an error result, not a success. */
export function batchSummary(
	verb: string,
	rows: readonly EntryOutcome[],
	condense?: (applied: string[]) => string,
): BatchResult {
	const changes = rows.filter((row) => row.ok && !row.unchanged);
	const applied = changes.length;
	const unchanged = rows.filter((row) => row.unchanged).length;
	const refused = rows.length - applied - unchanged;
	const counts = `${unchanged ? `; ${unchanged} unchanged` : ""}${refused ? `; ${refused} refused` : ""}`;
	// `condense` turns the applied rows' texts into one tail after the count, so a long batch does not echo every entry.
	const head =
		condense && applied > 0
			? `${verb} ${applied} of ${rows.length}: ${condense(changes.map((row) => row.text))}${counts}.`
			: `${verb} ${applied} of ${rows.length}${counts}.`;
	// A refusal beside applied rows is a warning to the caller: the rest of the batch did change something.
	const shown = (row: EntryOutcome) => (!row.ok && applied > 0 ? `Warning: ${row.text}` : row.text);
	const text = [head, ...rows.filter((row) => !condense || !row.ok || row.unchanged).map(shown)].join("\n");
	if (refused > 0 && refused === rows.length) throw new Error(text);
	return textResult(text);
}

/**
 * Any tool's write batch: each entry runs `one` in order, labelled by `label` when refused; the rest still run. The reply
 * is `verb N of M.` and one line per entry; when every entry is refused it is an error. A cancel mid-batch reports
 * which entries applied (`operation` names the batch in that receipt).
 */
export async function batchEntries<T>(
	entries: readonly T[],
	label: (entry: T, index: number) => string,
	one: (entry: T) => EntryResult | Promise<EntryResult>,
	options: { operation: string; verb: string; signal?: AbortSignal; condense?: (applied: string[]) => string },
): Promise<BatchResult> {
	const rows: EntryOutcome[] = [];
	for (const [index, entry] of entries.entries())
		await appendWrite(rows, options.operation, entries.length, label(entry, index), () => one(entry), options.signal);
	return batchSummary(options.verb, rows, options.condense);
}
