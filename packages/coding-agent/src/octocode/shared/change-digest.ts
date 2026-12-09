import { formatAgo } from "./format.ts";

/** Changes named per file, and files named per result: the digest stays one line. */
export const MAX_CHANGES = 3;
const MAX_FILES = 3;
const MAX_REASON = 80;

/** One recorded change of a file, as the digest tells it. */
export interface DigestChange {
	agent: string;
	at: number;
	reason?: string;
}

/**
 * The line a read of files carries about their recorded changes: `[src/a.ts changed: 2m ago swift-orca "fix retry"; 1h ago
 * calm-owl]`. Files without a recorded change are left out; undefined when none has one.
 */
export function digestLine(
	changes: ReadonlyMap<string, readonly DigestChange[]>,
	now: number,
	display: (file: string) => string = (file) => file,
): string | undefined {
	const parts = [...changes]
		.filter(([, rows]) => rows.length > 0)
		.slice(0, MAX_FILES)
		.map(([file, rows]) => {
			const told = rows.slice(0, MAX_CHANGES).map((row) => {
				const reason = row.reason?.replace(/\s+/g, " ").trim();
				const quoted = reason
					? ` "${reason.length > MAX_REASON ? `${reason.slice(0, MAX_REASON - 1)}…` : reason}"`
					: "";
				return `${formatAgo(Math.max(0, now - row.at))} ${row.agent}${quoted}`;
			});
			return `${display(file)} changed: ${told.join("; ")}`;
		});
	return parts.length > 0 ? `[${parts.join(" | ")}]` : undefined;
}
