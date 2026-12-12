import { isRecord } from "@octocodeai/octocode-contracts/guards";
import { sanitizeTerminalText } from "@octocodeai/octocode-common/sanitize";

export interface StatedPurpose {
	row?: number;
	mainGoal?: string;
	reasoning?: string;
	reason?: string;
}

export const cleanPurposeText = (value: unknown): string | undefined => {
	if (typeof value !== "string") return undefined;
	return sanitizeTerminalText(value).replace(/\s+/g, " ").trim() || undefined;
};

function stated(records: Record<string, unknown>[], row?: number): StatedPurpose | undefined {
	const first = (key: string) => records.map((record) => cleanPurposeText(record[key])).find(Boolean);
	const mainGoal = first("mainGoal");
	const reasoning = first("reasoning");
	const reason = first("reason");
	if (!mainGoal && !reasoning && !reason) return undefined;
	return { row, mainGoal, reasoning, reason: reason !== reasoning ? reason : undefined };
}

/** Only the explicit purpose fields and known query envelopes; never arbitrary payload arrays or source text. */
export function statedPurposes(value: unknown, returned = false): StatedPurpose[] {
	const inner = returned && isRecord(value) ? value.structuredContent : undefined;
	const data = isRecord(inner) || Array.isArray(inner) ? inner : value;
	const purposes: StatedPurpose[] = [];
	const rows = (list: unknown[]) => {
		for (const [position, row] of list.entries()) {
			if (!isRecord(row)) continue;
			const index =
				returned && typeof row.index === "number" && Number.isInteger(row.index) && row.index >= 0
					? row.index
					: position;
			const purpose = stated(returned && isRecord(row.data) ? [row, row.data] : [row], index);
			if (purpose) purposes.push(purpose);
		}
	};
	if (returned && Array.isArray(data)) rows(data);
	else if (isRecord(data)) {
		const top = stated([data]);
		if (top) purposes.push(top);
		if (Array.isArray(data.queries)) rows(data.queries);
		if (returned && Array.isArray(data.results)) rows(data.results);
	}
	const seen = new Set<string>();
	return purposes.filter((purpose) => {
		const key = JSON.stringify(purpose);
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}
