import { renderPrompt } from "../../../core/prompt-template.ts";
import { rewriteClaim } from "./claim-file.ts";
import type { Report } from "./pending.ts";

/**
 * A run is being resumed: marks each unread report of it (its text says its waiting and unanswered asks are out of date)
 * and rewrites its recovery copy. Returns the reports it marked.
 */
export function markSuperseded(pending: Iterable<Report>, id: string): Report[] {
	const marked: Report[] = [];
	for (const report of pending) {
		if (report.details.id !== id || report.superseded) continue;
		report.superseded = true;
		report.content = `${report.content}\n\n${renderPrompt("notices/subagents/superseded.md", { id })}`;
		rewriteClaim(report);
		marked.push(report);
	}
	return marked;
}
