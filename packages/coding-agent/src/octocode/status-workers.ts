import { dbWriterStats, type DbWriterStats } from "../../../db/src/api.ts";

const FALLBACK_TEXT: Record<NonNullable<DbWriterStats["fallback"]>, string> = {
	bun: "this build has no worker",
	"start-failed": "its worker could not start",
	"load-failed": "its worker did not load",
	crashed: "its worker crashed too often",
	closed: "closed",
};

function writerText(writer: DbWriterStats): string {
	const name = writer.role === "mirror" ? "transcript writer" : "database writer";
	if (writer.mode === "worker") return `${name} in a worker${writer.pending ? ` (${writer.pending} pending)` : ""}`;
	const ran = writer.inlineRuns
		? `; ${writer.inlineRuns} on this thread, ${writer.inlineMs} ms in all, longest ${writer.inlineMaxMs} ms`
		: "";
	const refused = writer.inlineRefused ? `; refused ${writer.inlineRefused} too large for this thread` : "";
	return `${name} on the main thread (${writer.fallback ? FALLBACK_TEXT[writer.fallback] : "inline"}${ran}${refused})`;
}

/**
 * One line naming where background work runs: each database writer started in this process. Work a
 * worker could not take runs on the main thread, where it delays input and rendering; this line is where that shows.
 */
export function workersLine(): string {
	const parts = dbWriterStats().map(writerText);
	return `Workers: ${parts.length ? parts.join("; ") : "none started"}`;
}
