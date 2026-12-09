import path from "node:path";
import type { FeatureSetup } from "../../core/features/index.ts";
import { MAX_CHANGES, digestLine } from "../shared/change-digest.ts";
import { recordedLocalReads } from "../shared/local-reads.ts";
export { digestLine } from "../shared/change-digest.ts";
import type { Team } from "./session.ts";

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
