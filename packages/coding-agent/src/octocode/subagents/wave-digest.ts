import path from "node:path";
import { shortPath } from "../../utils/display-path.ts";
import { visibleControls } from "@octocodeai/octocode-common/sanitize";
import { renderPrompt } from "../../core/prompt-template.ts";
import { fencedParts, fenceUntrusted, withoutSourceHeader } from "../shared/fence.ts";
import type { Report } from "./handoff/pending.ts";
import type { ResultDetails } from "./run-types.ts";

/** Reports flushed together above this count collapse into a single `< 12 KiB` wave digest message. */
export const WAVE_DIGEST_THRESHOLD = 8;

/** Strict UTF-8 byte ceiling for a collapsed wave digest delivered into the coordinator's context. */
export const MAX_WAVE_DIGEST_BYTES = 12 * 1024;

const COORDINATOR_SIGNAL_LINE = /^(?:For coordinator|Noticed|Ask user)\s*:/i;

interface WaveReportEntry {
	readonly reportId: string;
	readonly details: ResultDetails & { readonly reportId: string };
	readonly item?: string;
	readonly excerpt: string;
	readonly signals: readonly string[];
}

export interface WaveDigestDetails extends ResultDetails {
	readonly reportId: string;
	readonly waveCount: number;
	readonly waveOutcomes: Readonly<Record<string, number>>;
	readonly waveReports: readonly WaveReportEntry[];
}

function extractBody(content: string): string {
	const stripped = withoutSourceHeader(content).trim();
	const fenced = fencedParts(stripped);
	return (fenced ? fenced.body : stripped).trim();
}

function extractSignals(body: string): string[] {
	return body
		.split("\n")
		.map((line) => visibleControls(line).trim())
		.filter((line) => COORDINATOR_SIGNAL_LINE.test(line));
}

function oneLineSummary(body: string, maxChars: number): string {
	const clean = body
		.split("\n")
		.map((line) => line.trim())
		.find(
			(line) =>
				line.length > 0 &&
				!/^(?:done|partial|blocked|failed)\b[:.\s-]*$/i.test(line) &&
				!COORDINATOR_SIGNAL_LINE.test(line),
		);
	const raw = visibleControls(clean ?? body.split("\n")[0] ?? "")
		.replace(/\s+/g, " ")
		.trim();
	if (raw.length <= maxChars) return raw;
	return `${raw.slice(0, Math.max(24, maxChars - 1))}…`;
}

function reportPointer(details: ResultDetails): string | undefined {
	if (details.reportArtifact?.path) return shortPath(details.reportArtifact.path);
	const sessionDir = details.session?.dir ?? (details.session?.file ? path.dirname(details.session.file) : undefined);
	if (!sessionDir) return undefined;
	return shortPath(path.join(path.dirname(sessionDir), "report.md"));
}

function clampUtf8(text: string, maxBytes: number, footer: string): string {
	if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
	const footerBlock = `\n${footer}`;
	const budget = Math.max(256, maxBytes - Buffer.byteLength(footerBlock, "utf8") - 16);
	const lines = text.split("\n");
	const kept: string[] = [];
	let used = 0;
	for (const line of lines) {
		const lineBytes = Buffer.byteLength(line, "utf8") + 1;
		if (used + lineBytes > budget) break;
		kept.push(line);
		used += lineBytes;
	}
	return `${kept.join("\n")}${footerBlock}`;
}

/**
 * Collapse a simultaneous batch of `> 8` background subagent reports into a single `< 12 KiB` wave digest while
 * retaining every child's `reportId`, `ResultDetails`, `For coordinator:` / `Noticed:` / `Ask user:` lines, and
 * full report path so `ReportReceipts`, `sessionChildren`, `harvestReport` and `Provenance` remain 100% lossless.
 */
export function buildWaveDigest(
	batch: readonly Report[],
	items?: ReadonlyMap<string, string>,
): { report: Report; details: WaveDigestDetails } {
	const outcomes: Record<string, number> = {};
	const entries: WaveReportEntry[] = [];
	const attentionLines: string[] = [];
	const signalLines: string[] = [];
	const doneLines: string[] = [];

	for (const item of batch) {
		const reportId = item.reportId ?? item.details.id;
		const body = extractBody(item.content);
		const signals = extractSignals(body);
		const outcome = item.details.outcome ?? item.details.status;
		outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
		const linkedItem = items?.get(item.details.id);
		const pointer = reportPointer(item.details);
		const where = `${pointer ? ` · report ${pointer}` : ""}${
			item.superseded ? ` · ${renderPrompt("notices/subagents/superseded.md", { id: item.details.id }).trim()}` : ""
		}`;
		const roleGoal = `${item.details.profile ?? "agent"}: ${item.details.goal ?? "task"}`;

		entries.push({
			reportId,
			details: { ...item.details, reportId },
			...(linkedItem ? { item: linkedItem } : {}),
			excerpt: oneLineSummary(body, 200),
			signals,
		});

		for (const signal of signals) {
			signalLines.push(`${signal} (${item.details.id})`);
		}

		if (outcome !== "done") {
			const summary = oneLineSummary(body, 180);
			attentionLines.push(`- ${item.details.id} (${roleGoal}) -> ${outcome}: ${summary}${where}`);
		} else {
			const summary = oneLineSummary(body, 96);
			doneLines.push(`- ${item.details.id} (${item.details.profile ?? "agent"}): ${summary}${where}`);
		}
	}

	const countsText = Object.entries(outcomes)
		.map(([key, count]) => `${count} ${key}`)
		.join(", ");
	const header = `Background subagent wave settled (${batch.length} agents: ${countsText})`;
	const sections: string[] = [];

	if (attentionLines.length > 0) {
		sections.push(`Needs attention (${attentionLines.length}):\n${attentionLines.join("\n")}`);
	}
	if (signalLines.length > 0) {
		sections.push(signalLines.join("\n"));
	}
	if (doneLines.length > 0) {
		sections.push(`Completed (${doneLines.length}):\n${doneLines.join("\n")}`);
	}

	// The digest quotes children, so its lines sit in the fence for untrusted text like any single report.
	const content = fenceUntrusted(
		header,
		clampUtf8(
			sections.join("\n\n"),
			MAX_WAVE_DIGEST_BYTES - 1024,
			"[Wave digest truncated to stay under 12 KiB; read individual scratch report.md files for full details.]",
		),
	);

	const last = batch[batch.length - 1];
	const primaryReportId = last.reportId ?? last.details.id;
	const aggregateOutcome =
		(outcomes.failed ?? 0) > 0
			? "failed"
			: (outcomes.blocked ?? 0) > 0
				? "blocked"
				: (outcomes.partial ?? 0) > 0
					? "partial"
					: last.details.outcome;

	const details: WaveDigestDetails = {
		...last.details,
		...(aggregateOutcome ? { outcome: aggregateOutcome } : {}),
		summary: `Wave · ${batch.length} subagents (${countsText})`,
		reportId: primaryReportId,
		waveCount: batch.length,
		waveOutcomes: outcomes,
		waveReports: entries,
	};

	const report: Report = {
		reportId: primaryReportId,
		content,
		details,
		wake: batch.some((candidate) => candidate.wake),
	};
	return { report, details };
}
