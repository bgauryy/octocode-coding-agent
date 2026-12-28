import { fencedParts, withoutSourceHeader } from "../shared/fence.ts";
import { contentText } from "../shared/util.ts";
import { asRecord } from "@octocodeai/octocode-contracts/guards";
import { displayText } from "../render/display.ts";
import { AGENT_RESULT_TYPE } from "../shared/messages.ts";
import { withoutOutcome } from "./report-display.ts";
import { RESULT_LABEL } from "./result-schema.ts";
import type { ResultDetails, RunDetails } from "./run-types.ts";

function reportBody(text: string, footer: string, result: ResultDetails["structured"]) {
	if (!result) return [text, footer].filter(Boolean).join("\n\n");
	const prose = text.split(RESULT_LABEL, 1)[0].trimEnd().slice(0, 16000);
	const verdict = `Structured result: ${result.status}${result.error ? ` (${result.error.code})` : ""}.`;
	return [result.status === "valid" ? prose : withoutOutcome(prose), verdict, result.notes, footer]
		.filter(Boolean)
		.join("\n\n");
}

/** The worker's report and any host warning are separate from the model's framing. */
export function taskReport(text: string, details?: Partial<RunDetails>) {
	const fenced = fencedParts(text);
	if (!fenced && !details?.structured) return undefined;
	return reportBody(fenced?.body ?? text, fenced?.footer ?? "", details?.structured);
}

export function projectAgentOutput(name: string, result: unknown): string | undefined {
	if (name !== "agent" && name !== AGENT_RESULT_TYPE) return undefined;
	const { content, details } = asRecord(result);
	if (name === "agent") {
		const info = asRecord(details) as Partial<RunDetails>;
		const body = taskReport(displayText(result), info);
		if (body === undefined) return undefined;
		const failed =
			info.status === "failed" || info.outcome === "failed" || (info.structured && info.structured.status !== "valid");
		const summary = failed ? "Failed" : (info.outcome ?? info.status ?? "Report");
		return [`${summary} · ${info.id ?? "worker"}`, body].join("\n");
	}
	const report = presentAgentReport(content, asRecord(details));
	return `${report.summary}\n${report.body}`;
}

/** Semantic report shared by terminal and browser adapters; neither interface parses the other's rendered output. */
export function presentAgentReport(content: unknown, details: Partial<ResultDetails> = {}) {
	const [head = "", ...rest] = withoutSourceHeader(contentText(content)).split("\n");
	const text = rest.join("\n");
	const fenced = fencedParts(text);
	const result = details.structured;
	const body = reportBody(fenced?.body ?? text, fenced?.footer ?? "", result);
	return {
		id: details.id,
		goal: details.goal,
		status: details.status,
		outcome: details.outcome,
		summary: result ? (details.summary ?? head).slice(0, 1000) : (details.summary ?? head),
		body,
		...(result
			? {
					structured: {
						version: result.version,
						schemaHash: result.schemaHash,
						status: result.status,
						...(result.error ? { error: result.error } : {}),
					},
				}
			: {}),
		files: [details.session?.file, details.notices?.file].filter((file): file is string => Boolean(file)),
	};
}
