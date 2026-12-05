import path from "node:path";
import type { FeatureSetup } from "../../core/features/index.ts";
import { formatAgo } from "../shared/format.ts";
import { recordedLocalReads } from "../shared/local-reads.ts";
import type { Team } from "./session.ts";

/** Changes named per file, and files named per result: the digest stays one line. */
const MAX_CHANGES = 3;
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

/**
 * Appends `digestLine` to a reader's result for the files it credited as read, so whoever reads a file sees who last
 * changed it and why. It reads only the team's edit log; a log that cannot be read leaves the result as it was.
 */
export function registerReadDigest(api: FeatureSetup, team: Team, now: () => number = Date.now): void {
	api.bus.on("tool_result", async (event, ctx) => {
		if (event.isError || event.parentToolCallId) return undefined;
		const files = [...new Set(recordedLocalReads(event.details).map((read) => read.file))];
		const log = files.length > 0 ? team.editLog() : undefined;
		if (!log) return undefined;
		let line: string | undefined;
		try {
			line = digestLine(log.recent(files, MAX_CHANGES), now(), (file) => path.relative(ctx.cwd, file) || file);
		} catch {
			return undefined;
		}
		if (!line) return undefined;
		return {
			content: [...event.content, { type: "text" as const, text: line }],
			...(event.structuredContent === undefined ? {} : { structuredContent: event.structuredContent }),
		};
	});
}
