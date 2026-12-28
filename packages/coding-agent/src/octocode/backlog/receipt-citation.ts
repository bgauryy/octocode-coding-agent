import { escapeRegExp as escape } from "@octocodeai/octocode-common/regexp";
import { clip } from "../shared/text.ts";
import type { CompletionArgument } from "./completion-key.ts";
import {
	type Entry,
	type FreshReceipt,
	editsSincePassingCheck,
	freshPassingReceipts,
	receiptOfJob,
} from "./receipts.ts";

/** A `receipt` value that says why no check applies: `none: <reason>`. The completion then stays text-only. */
const NONE = /^none\s*:\s*(\S[\s\S]*)$/i;

const age = (startedAt: number, now: number): string => {
	const seconds = Math.max(0, Math.round((now - startedAt) / 1000));
	return seconds < 90
		? `${seconds}s ago`
		: seconds < 5400
			? `${Math.round(seconds / 60)}m ago`
			: `${Math.round(seconds / 3600)}h ago`;
};

const listed = (receipts: readonly FreshReceipt[], now: number) =>
	receipts
		.map((receipt) => `- ${receipt.id}: ${clip(receipt.command, 120)} (${age(receipt.startedAt, now)})`)
		.join("\n");

/** Whether the command appears in the text as a whole command, not inside a longer word. */
function mentions(text: string, command: string): boolean {
	return new RegExp(`(?<![\\w-])${escape(command.trim())}(?![\\w-])`).test(text.replace(/\s+/g, " "));
}

export interface CitedCompletion<C> {
	completion: C;
	/** Lines for the done reply about the evidence: what was attached, or what stands unchecked. */
	notes: string[];
}

/**
 * Settles which shell receipt a `done` cites, from the saved entries of this session. A `receipt` given is the model's
 * choice: `none: <reason>` keeps the completion text-only. Without one, the single fresh passing receipt whose command
 * the verification text names is attached; two or more such receipts are an ambiguity the model must settle (a refusal,
 * the item untouched). Otherwise the completion stands as text and the notes list the candidates, the files edited since
 * the newest passing check, or that no check ran. A receipt is never made up and a stale one stays stale.
 */
export function citeReceipt<C extends { receipt?: unknown; verification: CompletionArgument["verification"] }>(
	completion: C,
	entries: readonly Entry[],
	now = Date.now(),
): CitedCompletion<C> {
	const given = typeof completion.receipt === "string" ? completion.receipt.trim() : undefined;
	if (given !== undefined) {
		const none = NONE.exec(given);
		if (!none) {
			const resolved = receiptOfJob(entries, given);
			if (resolved)
				return {
					completion: { ...completion, receipt: resolved },
					notes: [`Warning: resolved job id ${given} to receipt ${resolved}.`],
				};
			return { completion, notes: [] };
		}
		const { receipt: _none, ...rest } = completion;
		return { completion: rest as C, notes: [`Receipt: none, by choice (${clip(none[1].trim(), 160)})`] };
	}
	if (completion.verification.status !== "passed") return { completion, notes: [] };
	const fresh = freshPassingReceipts(entries);
	const named = fresh.filter((receipt) => mentions(completion.verification.summary, receipt.command));
	if (named.length === 1)
		return {
			completion: { ...completion, receipt: named[0].id },
			notes: [
				`Receipt: attached ${named[0].id} (${clip(named[0].command, 120)}; exit 0; ${age(named[0].startedAt, now)})`,
			],
		};
	const receiptChoice = 'completion.receipt set to one id, or to "none: <why no check applies>".';
	if (named.length > 1)
		throw new Error(
			`The verification names ${named.length} fresh passing checks of this session:\n${listed(named, now)}\nNeeds ${receiptChoice}`,
		);
	const notes: string[] = [];
	if (fresh.length)
		notes.push(
			`Receipt: none attached; this session has fresh passing checks the verification does not name:\n${listed(fresh, now)}\nNext time, set ${receiptChoice}`,
		);
	else {
		const since = editsSincePassingCheck(entries);
		notes.push(
			since.command
				? `Receipt: none attached; ${since.files.length ? `edited since the last passing check (${clip(since.command, 120)}): ${clip(since.files.join(", "), 240)}` : `the last passing check (${clip(since.command, 120)}) is stale (a later edit or another process changed the workspace)`}.`
				: `Receipt: none attached; no fresh passing check ran with verify: true in this session${since.files.length ? `; edited: ${clip(since.files.join(", "), 240)}` : ""}.`,
		);
	}
	return { completion, notes };
}
