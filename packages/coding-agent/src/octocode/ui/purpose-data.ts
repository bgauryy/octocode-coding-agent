import { isRecord } from "@octocodeai/octocode-contracts/guards";
import { cleanPurposeText, type StatedPurpose } from "../shared/tool-purpose.ts";
export { cleanPurposeText, statedPurposes, type StatedPurpose } from "../shared/tool-purpose.ts";

/** Omit repeated metadata only for the same query (or an identical top-level field). */
export function remainingPurposes(purposes: StatedPurpose[], shown: StatedPurpose[]): StatedPurpose[] {
	return purposes.flatMap((purpose) => {
		const same = shown.filter((entry) => entry.row === purpose.row);
		const keep = (text: string | undefined) =>
			text && !same.some((entry) => [entry.mainGoal, entry.reasoning, entry.reason].includes(text)) ? text : undefined;
		const next = {
			row: purpose.row,
			mainGoal: keep(purpose.mainGoal),
			reasoning: keep(purpose.reasoning),
			reason: keep(purpose.reason),
		};
		return next.mainGoal || next.reasoning || next.reason ? [next] : [];
	});
}

/** A display copy: dedicated purpose rows own only the fields they actually show. */
export function purposeArguments(args: unknown, purposes: StatedPurpose[], compactQueries = false): unknown {
	if (!isRecord(args) || purposes.length === 0) return args;
	const strip = (record: Record<string, unknown>, row?: number) => {
		const copy = { ...record };
		for (const key of ["mainGoal", "reasoning", "reason"] as const)
			if (
				purposes.some(
					(purpose) =>
						purpose.row === row && purpose[key] !== undefined && purpose[key] === cleanPurposeText(record[key]),
				)
			)
				delete copy[key];
		return copy;
	};
	const copy = strip(args);
	if (Array.isArray(args.queries)) {
		const queries = args.queries.map((query, position) => {
			if (!isRecord(query)) return query;
			return strip(query, position);
		});
		copy.queries = compactQueries
			? queries
					.map((query, index) => {
						const fields = isRecord(query)
							? Object.entries(query)
									.map(([key, value]) => `${key}=${JSON.stringify(value) ?? String(value)}`)
									.join(" ")
							: JSON.stringify(query);
						return `Query ${index + 1}: ${fields}`;
					})
					.join("\n")
			: queries;
	}
	return copy;
}
