import { agentReceiptState, dispatchedChild } from "../shared/agent-task-batch.ts";
import { isMcpToolName } from "@octocodeai/octocode-common/mcp-names";
import { redactSecrets } from "@octocodeai/octocode-common/sanitize";
import { cutText } from "@octocodeai/octocode-common/text";
import { formatAnchor } from "@octocodeai/octocode-contracts/evidence";
import { isRecord } from "@octocodeai/octocode-contracts/guards";
import { EVIDENCE_HEADING } from "../../core/compaction/summary-view.ts";
import type { SessionBeforeCompactEvent } from "../../core/features/index.ts";
import { renderPrompt } from "../../core/prompt-template.ts";
import { cleanPurposeText, statedPurposes } from "../shared/tool-purpose.ts";
import { compactedEntryIds } from "./archive.ts";

interface Call {
	name: string;
	args: unknown;
	entry?: string;
	result?: { details?: unknown; structuredContent?: unknown; isError?: boolean };
	id?: string;
	resultEntry?: string;
}

function label(value: unknown, max: number): string {
	const text = redactSecrets(cleanPurposeText(value) ?? "")
		.replaceAll("<", "‹")
		.replaceAll(">", "›")
		.replaceAll("`", "′");
	return text.length <= max ? text : cutText(text, max - 1, { chars: true }) + "…";
}

function describe(call: Call): string {
	const args = isRecord(call.args) ? call.args : {};
	const requested = statedPurposes(args);
	const details = call.result?.details;
	const structured = call.result?.structuredContent ?? (isRecord(details) ? details.structuredContent : undefined);
	const reported = !requested.length && !cleanPurposeText(args.goal) && isMcpToolName(call.name);
	const purposes = reported ? statedPurposes(structured, true) : requested;
	const goal = label(purposes.find((item) => item.mainGoal)?.mainGoal ?? args.goal, 90);
	const reasons = new Set<string>();
	for (const item of purposes) {
		for (const value of [item.reason, item.reasoning]) {
			const reason = label(value, 105);
			if (reason && reason !== goal) reasons.add(reason);
		}
		if (reasons.size >= 2) break;
	}
	const text = [
		goal && "goal " + JSON.stringify(goal),
		...[...reasons].slice(0, 2).map((text) => "reason " + JSON.stringify(text)),
	]
		.filter(Boolean)
		.join(" · ");
	return reported && text ? "server-reported " + text : text;
}

function outcome(call: Call): string {
	if (!call.result) return "no matching result";
	const details = call.result.details;
	const status = call.result.isError === true ? "error" : "returned";
	if (call.name === "agent" && isRecord(details)) {
		if (Array.isArray(details.batch) && details.batch.length) {
			const batch = details.batch;
			const rows = batch.slice(0, 4).map((row, i) => {
				const child = dispatchedChild(row);
				const goal = label(isRecord(row) ? row.goal : undefined, 60);
				const state = child
					? (agentReceiptState(child, isRecord(row) && row.isError === true) ?? "returned")
					: isRecord(row) && row.ok === false
						? "error"
						: "unknown";
				return "#" + (i + 1) + " " + state + (goal ? " " + JSON.stringify(goal) : "");
			});
			return (
				"dispatch · " +
				rows.join(" · ") +
				(batch.length > rows.length ? " · +" + (batch.length - rows.length) + " more" : "")
			);
		}
		return agentReceiptState(details, call.result.isError) ?? status;
	}
	if (call.name !== "bash" || !isRecord(details)) return status;
	if (typeof details.termination === "string" && ["timeout", "aborted", "terminated"].includes(details.termination))
		return details.termination;
	return Number.isSafeInteger(details.exitCode) ? status + " · exit " + String(details.exitCode) : status;
}

/** Match by id, never by position. Keep identifiers only for aligned persisted transcript entries. */
export function toolEvidence(
	preparation: SessionBeforeCompactEvent["preparation"],
	sessionId: string | undefined,
	budget: number,
): string {
	if (budget < 160) return "";
	const ids = sessionId ? compactedEntryIds(preparation) : undefined;
	// Retain only the recent calls that can appear inline. Earlier calls remain in the archive.
	const calls: Call[] = [];
	let total = 0;
	const groups = [preparation.messagesToSummarize, preparation.turnPrefixMessages];
	let index = 0;
	for (const group of groups) {
		for (const message of group) {
			const entry = ids?.[index++];
			if (message.role === "assistant" && Array.isArray(message.content)) {
				for (const part of message.content) {
					if (!part || part.type !== "toolCall" || typeof part.name !== "string") continue;
					const call: Call = { id: part.id, name: part.name, args: part.arguments, entry };
					total++;
					if (calls.length === 8) calls.shift();
					calls.push(call);
				}
			}
		}
	}
	if (!calls.length) return "";
	// Only index ids that can appear. Include older occurrences of those ids to detect ambiguous matches.
	const wanted = new Set(calls.map((call) => call.id).filter(Boolean));
	const pending = new Map<string, Call | null>();
	index = 0;
	let ordinal = 0;
	for (const group of groups) {
		for (const message of group) {
			const entry = ids?.[index++];
			if (message.role === "assistant" && Array.isArray(message.content)) {
				for (const part of message.content) {
					if (!part || part.type !== "toolCall" || typeof part.name !== "string") continue;
					const call = calls[ordinal++ - (total - calls.length)];
					if (wanted.has(part.id)) pending.set(part.id, pending.has(part.id) ? null : (call ?? null));
				}
			} else if (message.role === "toolResult") {
				const call = pending.get(message.toolCallId);
				if (call === null) {
					pending.delete(message.toolCallId);
					continue;
				}
				if (!call || call.name !== message.toolName) continue;
				call.result = message;
				call.resultEntry = entry;
				pending.delete(message.toolCallId);
			}
		}
	}
	const heading = (shown: number) =>
		"\n\n" +
		EVIDENCE_HEADING +
		"\n" +
		renderPrompt("workflows/compaction/tool-evidence.md", { shown, total, anchors: !!ids });
	let left = budget - heading(calls.length).length;
	const rows: string[] = [];
	for (let i = calls.length - 1; i >= 0 && left > 20; i--) {
		const call = calls[i];
		const entryId = call.result ? call.resultEntry : call.entry;
		const anchor =
			sessionId &&
			entryId &&
			[sessionId, entryId].every((id) => typeof id === "string" && id.length <= 256 && !/[\uD800-\uDFFF]/u.test(id))
				? formatAnchor({ kind: "transcript", sessionId, entryId })
				: "";
		const name = label(call.name, 60);
		const status = outcome(call);
		let row = "\n- " + [name, describe(call), status, anchor].filter(Boolean).join(" · ");
		if (row.length > left && !rows.length) row = "\n- " + [name, status, anchor].filter(Boolean).join(" · ");
		if (row.length > left) break;
		rows.push(row);
		left -= row.length;
	}
	return rows.length ? heading(rows.length) + rows.reverse().join("") : "";
}
