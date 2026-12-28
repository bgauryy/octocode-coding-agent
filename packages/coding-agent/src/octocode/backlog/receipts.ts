import { redactSecrets } from "@octocodeai/octocode-common/sanitize";
import type { Completion } from "@octocodeai/octocode-contracts/backlogs";
import { isRecord } from "@octocodeai/octocode-contracts/guards";
import { currentMutationRevision, mutationEpoch } from "../files/feedback/revisions.ts";
import { receiptId } from "../files/bash/verification.ts";
import { isChangeTool } from "../../core/tools/tool-names.ts";
import { JOB_TYPE } from "../shared/messages.ts";
import { clip } from "../shared/text.ts";

export type CompletionReceipt = NonNullable<Completion["receipt"]>;

/** The reference that names the newest receipt of this session, for a model that was not shown an id. */
const LATEST_RECEIPT = "latest";

/** Marks the note a skipped QA review leaves; a completion written with it records `qa: skipped`. */
export const QA_SKIPPED_PREFIX = "QA skipped:";

/** Marks the note of a review that has no verdict yet: it runs in the background, or reruns when a reviewer can start; a completion written with it records `qa: owed`. */
export const QA_OWED_PREFIX = "QA owed:";

const QA_SKIPPED = new RegExp(`^${QA_SKIPPED_PREFIX}`, "m");
const QA_OWED = new RegExp(`^${QA_OWED_PREFIX}`, "m");

/** The `qa` field a completion written with `note` records: its review is owed, was skipped, or neither. */
export const qaMark = (note: string | undefined): Pick<Completion, "qa"> =>
	note && QA_OWED.test(note) ? { qa: "owed" } : note && QA_SKIPPED.test(note) ? { qa: "skipped" } : {};

/** Finds a receipt by a reference (an id or `latest`) among this session's saved bash results; throws when none resolves. */
export type ReceiptLookup = (ref: string) => CompletionReceipt;

export interface Entry {
	type: string;
	message?: unknown;
	customType?: string;
	details?: unknown;
}

const STATES = new Set(["running", "finished", "failed", "stopped"]);

/** The `details` of a saved `bash` result, or of a background job's exit report (a check that ran or moved to the background finishes there). */
function bashDetails(entry: Entry): Record<string, unknown> | undefined {
	if (entry.type === "custom_message")
		return entry.customType === JOB_TYPE && isRecord(entry.details) ? entry.details : undefined;
	const message = entry.type === "message" && isRecord(entry.message) ? entry.message : undefined;
	return message?.role === "toolResult" && message.toolName === "bash" && isRecord(message.details)
		? message.details
		: undefined;
}

/** The receipt a saved `bash` result or job exit report holds in `details.verification`, or undefined when it holds none. */
function receiptOf(entry: Entry): Record<string, unknown> | undefined {
	const receipt = bashDetails(entry)?.verification;
	return isRecord(receipt) &&
		typeof receipt.command === "string" &&
		typeof receipt.sessionId === "string" &&
		typeof receipt.startedAt === "number" &&
		typeof receipt.mutationEpoch === "string" &&
		typeof receipt.revisionAtLaunch === "number" &&
		typeof receipt.state === "string" &&
		STATES.has(receipt.state)
		? receipt
		: undefined;
}

/** The receipt's facts as they stand now: stale also when a later edit or another process has moved the workspace on. */
function facts(receipt: Record<string, unknown>): CompletionReceipt {
	const sessionId = receipt.sessionId as string;
	const revisionAtLaunch = receipt.revisionAtLaunch as number;
	const mutationEpochSaved = receipt.mutationEpoch as string;
	return {
		id: receiptId({
			sessionId,
			startedAt: receipt.startedAt as number,
			command: receipt.command as string,
		}),
		// The board is exported and shown in the browser: keep secrets in the command out of it. The id hashes the original.
		command: redactSecrets(receipt.command as string),
		state: receipt.state as CompletionReceipt["state"],
		...(typeof receipt.exitCode === "number" || receipt.exitCode === null ? { exitCode: receipt.exitCode } : {}),
		stale:
			receipt.stale === true ||
			mutationEpochSaved !== mutationEpoch ||
			currentMutationRevision(sessionId) !== revisionAtLaunch,
		mutationEpoch: mutationEpochSaved,
		revisionAtLaunch,
		...(typeof receipt.revisionAtCompletion === "number" ? { revisionAtCompletion: receipt.revisionAtCompletion } : {}),
	};
}

/** The receipt id of the background job `jobId` (`bash-<n>`) when it ran with `verify: true`, else undefined. */
export function receiptOfJob(entries: readonly Entry[], jobId: string): string | undefined {
	let found: string | undefined;
	for (const entry of entries) {
		const receipt = receiptOf(entry);
		if (receipt && bashDetails(entry)?.id === jobId) found = receiptId(receipt as never);
	}
	return found;
}

/** The command of the newest background job that finished with exit 0 but carries no receipt (it ran without `verify: true`), if any. */
function unrecordedPassingJob(entries: readonly Entry[]): string | undefined {
	let command: string | undefined;
	for (const entry of entries) {
		if (receiptOf(entry)) continue;
		const details = bashDetails(entry);
		if (entry.type === "custom_message" && details?.ok === true && typeof details.command === "string")
			command = details.command;
	}
	return command;
}

/** A lookup over `entries`, the saved entries of this session's branch; a newer result of the same receipt wins. */
export function receiptLookup(entries: () => readonly Entry[]): ReceiptLookup {
	return (ref) => {
		const wanted = ref.trim();
		let found: Record<string, unknown> | undefined;
		for (const entry of entries()) {
			const receipt = receiptOf(entry);
			if (!receipt) continue;
			if (wanted === LATEST_RECEIPT || receiptId(receipt as never) === wanted) found = receipt;
			else if (bashDetails(entry)?.id === wanted) found = receipt;
		}
		if (!found) {
			const unrecorded = wanted === LATEST_RECEIPT ? unrecordedPassingJob(entries()) : undefined;
			const ran = unrecorded
				? ` Its background job \`${clip(unrecorded, 120)}\` passed but ran without \`verify: true\`, so no receipt exists for it.`
				: "";
			throw new Error(
				wanted === LATEST_RECEIPT
					? `completion.receipt: this session has no bash result with a receipt. Only a bash call with \`verify: true\` records one (in the foreground or background); a check run without it records none.${ran} Rerun the passing check with \`verify: true\` (background is fine) and cite "latest", or complete without \`receipt\` (text-only evidence).`
					: `completion.receipt ${wanted} is not a receipt of this session: use the id a verify: true bash result printed, or "${LATEST_RECEIPT}".`,
			);
		}
		return facts(found);
	};
}

/** A passing check this session ran that no later edit has moved past, with when it started. */
export interface FreshReceipt extends CompletionReceipt {
	startedAt: number;
}

/**
 * The session's receipts that show a passing check now: exited 0 and not stale (no edit or other process has moved the
 * workspace since it ran, so it also postdates this session's last edit). Oldest first; a newer result of the same
 * receipt wins. Stale and failed receipts are never listed.
 */
export function freshPassingReceipts(entries: readonly Entry[]): FreshReceipt[] {
	const byId = new Map<string, FreshReceipt>();
	for (const entry of entries) {
		const receipt = receiptOf(entry);
		if (!receipt) continue;
		const known = facts(receipt);
		byId.delete(known.id);
		if (known.state === "finished" && known.exitCode === 0 && !known.stale)
			byId.set(known.id, { ...known, startedAt: receipt.startedAt as number });
	}
	return [...byId.values()];
}

/** What a session's saved entries say of edits and checks: the files `file` edited after the newest fresh passing check, and the command of the newest passing one. */
export function editsSincePassingCheck(entries: readonly Entry[]): { files: string[]; command?: string } {
	let command: string | undefined;
	let files = new Set<string>();
	for (const entry of entries) {
		const receipt = receiptOf(entry);
		if (receipt) {
			if (receipt.state === "finished" && receipt.exitCode === 0) {
				command = redactSecrets(receipt.command as string);
				// Only a check that no edit has moved past answers for the files edited before it.
				if (!facts(receipt).stale) files = new Set();
			}
			continue;
		}
		const message = entry.type === "message" && isRecord(entry.message) ? entry.message : undefined;
		if (message?.role !== "toolResult" || !isChangeTool(message.toolName) || !isRecord(message.details)) continue;
		const outcomes = message.details.outcomes;
		if (!Array.isArray(outcomes)) continue;
		for (const outcome of outcomes)
			if (isRecord(outcome) && outcome.ok === true && typeof outcome.path === "string") files.add(outcome.path);
	}
	return { files: [...files], ...(command ? { command } : {}) };
}

/** The indicator a reader sees beside a completion's verification: what the evidence says about the command, never that the goal is met. */
export type EvidenceIndicator = "Recorded check" | "Reported" | "Skipped" | "QA owed" | "Stale";

export function evidenceIndicator(completion: Pick<Completion, "receipt" | "qa">): EvidenceIndicator {
	const { receipt } = completion;
	if (receipt)
		return receipt.stale
			? "Stale"
			: receipt.state === "finished" && receipt.exitCode === 0
				? "Recorded check"
				: "Reported";
	if (completion.qa === "owed") return "QA owed";
	return completion.qa === "skipped" ? "Skipped" : "Reported";
}

/** One line for the indicator and, with a receipt, the command and its exit. */
export function evidenceLine(completion: Pick<Completion, "receipt" | "qa">): string {
	const { receipt } = completion;
	const label = evidenceIndicator(completion);
	if (!receipt)
		return `Evidence: ${label}${label === "Skipped" ? " (QA did not run)" : label === "QA owed" ? " (the review has no verdict yet)" : " (text only)"}`;
	const exit = receipt.exitCode === undefined ? receipt.state : `exit ${receipt.exitCode}`;
	return `Evidence: ${label} (${receipt.id}: ${receipt.command}; ${exit}${receipt.stale ? "; later edits or another process" : ""})`;
}

/** What the reviewer is told of how a completion was verified: the holder's words and status, and the receipt's facts when it cites one. */
export function qaVerification(
	verification: Completion["verification"],
	receipt: CompletionReceipt | undefined,
): string {
	return `${verification.summary} (status: ${verification.status})${receipt ? `\n${evidenceLine({ receipt })}` : ""}`;
}

/**
 * The completion with its cited receipt resolved to facts and its QA outcome recorded. A retry of a completion already
 * written keeps the facts it was written with, so it replays instead of conflicting with a check that has since gone stale.
 */
export function withEvidence<C extends { operationKey: string; receipt?: unknown }>(
	completion: C,
	lookup: ReceiptLookup | undefined,
	note: string | undefined,
	written: readonly Pick<Completion, "operationKey" | "receipt" | "qa">[] | undefined,
): Omit<C, "receipt"> & Pick<Completion, "receipt" | "qa"> {
	const { receipt: cited, ...rest } = completion;
	const previous = written?.find((done) => done.operationKey === completion.operationKey);
	if (previous)
		return {
			...rest,
			...(previous.receipt ? { receipt: previous.receipt } : {}),
			...(previous.qa ? { qa: previous.qa } : {}),
		};
	if (cited !== undefined && typeof cited !== "string")
		throw new Error('completion.receipt must be a receipt id or "latest".');
	if (cited !== undefined && !lookup)
		throw new Error("completion.receipt needs the session that ran the check: cite it from that session.");
	return {
		...rest,
		...(cited !== undefined && lookup ? { receipt: lookup(cited) } : {}),
		...qaMark(note),
	};
}
