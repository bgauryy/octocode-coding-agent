import { isRecord } from "@octocodeai/octocode-contracts/guards";
import { skillBlocksIn, skillsOf } from "./skill-blocks.ts";

/** The session entry that records a child's latest assignment text (`subagents/identity-reminder.ts` writes it; compaction reads it to reserve room). */
export const IDENTITY_ENTRY = "octocode-subagent-identity";

/** The fields of a session entry this module reads; a session entry satisfies it. */
export interface BranchEntry {
	type: string;
	customType?: string;
	data?: unknown;
	message?: { role: string };
}

export interface IdentityRecord {
	version: 1;
	/** The child the text names; an entry for another id is not this child's. */
	id: string;
	text: string;
}

function identityRecord(data: unknown, id: string): IdentityRecord | undefined {
	return isRecord(data) && data.version === 1 && data.id === id && typeof data.text === "string" && data.text !== ""
		? { version: 1, id, text: data.text }
		: undefined;
}

/** The latest valid identity record on `branch` for child `id`. */
export function latestIdentity(branch: readonly BranchEntry[], id: string): IdentityRecord | undefined {
	for (let at = branch.length - 1; at >= 0; at--) {
		const entry = branch[at];
		if (entry.type !== "custom" || entry.customType !== IDENTITY_ENTRY) continue;
		const record = identityRecord(entry.data, id);
		if (record) return record;
	}
	return undefined;
}

/** Space reserved before optional recovery: the latest assignment will follow it, including required skill snapshots. */
export function identityRecoveryText(branch: readonly BranchEntry[]): string {
	for (let at = branch.length - 1; at >= 0; at--) {
		const entry = branch[at];
		if (entry.type !== "custom" || entry.customType !== IDENTITY_ENTRY || !isRecord(entry.data)) continue;
		const record = typeof entry.data.id === "string" ? identityRecord(entry.data, entry.data.id) : undefined;
		if (record) return record.text;
	}
	return "";
}

/** Required workflows from superseded assignments, unless explicitly loaded again after the replacement. */
export function inactiveAssignmentSkills(branch: readonly BranchEntry[]): Set<string> {
	const inactive = new Set<string>();
	let current = new Set<string>();
	for (const entry of branch) {
		if (
			entry.type === "custom" &&
			entry.customType === IDENTITY_ENTRY &&
			isRecord(entry.data) &&
			typeof entry.data.text === "string"
		) {
			for (const name of current) inactive.add(name);
			current = skillBlocksIn(entry.data.text);
			for (const name of current) inactive.delete(name);
		} else if (entry.type === "message" && entry.message?.role !== "custom") {
			for (const { name } of skillsOf(entry.message)) inactive.delete(name);
		}
	}
	return inactive;
}
