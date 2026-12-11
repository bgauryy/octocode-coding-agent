import type { ToolDisplay } from "@octocodeai/octocode-contracts";
import { isRecord } from "@octocodeai/octocode-contracts/guards";
import { sanitizeTerminalText } from "@octocodeai/octocode-common/sanitize";
import { clip } from "../shared/text.ts";
import type { TimerWakeDetails } from "./model.ts";

const clean = (text: string, max: number) => clip(sanitizeTerminalText(text), max);

/**
 * A timer's wake in the chat: a card in the warning tone, set apart from replies. It names the timer and why it fired,
 * then the note; the last check's result follows (the client folds it to its first line while collapsed).
 */
export function timerMessageDisplay(details: unknown, text: string): ToolDisplay {
	if (!isRecord(details) || typeof details.id !== "number")
		return { title: "⏰ Notify", outcome: { text: clean(text, 400), tone: "warning" }, blocks: [] };
	const wake = details as unknown as TimerWakeDetails;
	const ended = wake.status === "active" ? "" : ` · ${wake.status}`;
	const output = wake.output?.trim();
	const exit = wake.exit !== null ? `exit ${wake.exit}: ` : "";
	return {
		title: "⏰ Notify",
		summary: `${wake.id}: ${clean(wake.reason, 200)}${ended}`,
		outcome: { text: clean(wake.note, 2000), tone: "warning" },
		blocks:
			output || wake.exit !== null
				? [{ type: "text", text: `${exit}${clean(output ?? "", 2000)}`, tone: "muted" }]
				: [],
	};
}
