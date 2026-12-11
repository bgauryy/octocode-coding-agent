import type { ToolDisplay } from "@octocodeai/octocode-contracts";
import { isRecord } from "@octocodeai/octocode-contracts/guards";
import { endedOutcome } from "../render/display.ts";
import { isInformativeReason } from "../shared/reason.ts";
import { clip } from "../shared/text.ts";
import { formatDuration } from "../shared/format.ts";
import type { TaskDetails } from "./report.ts";

/** A finished job: `Web(task-1: fetch …) · background`, `↳ why`, `⎿ finished after 3s`, then what the work returned. */
export function taskMessageDisplay(text: string, details?: unknown): ToolDisplay {
	const facts = isRecord(details) ? (details as Partial<TaskDetails>) : {};
	const [head = "", ...rest] = text.split("\n");
	const name = facts.tool ? facts.tool.replace(/^mcp__/, "") : "Job";
	const summary =
		facts.how !== undefined && facts.seconds !== undefined
			? `${facts.how} after ${formatDuration(facts.seconds * 1000)}`
			: head;
	const body = rest.slice(1).join("\n").trim();
	return {
		title: name,
		summary: facts.id ? `${facts.id}: ${facts.title ?? ""}` : head,
		meta: ["background"],
		...(isInformativeReason(facts.why) ? { reason: clip(facts.why ?? "", 200) } : {}),
		outcome: endedOutcome(summary, facts.ok === true, facts.interrupted === true),
		blocks: body ? [{ type: "text", text: body }] : [],
	};
}
