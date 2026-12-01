import type { WarningEntry, WarningSeverity } from "@octocodeai/octocode-contracts";

const MARK: Record<WarningSeverity, string> = { error: "✗", warning: "⚠", info: "ℹ" };
const ORDER: WarningSeverity[] = ["error", "warning", "info"];

/**
 * The terminal view of the list: unresolved entries by severity (errors first), each as `⚠ title`, its detail lines
 * indented, then `Fix: <command or url>`. Empty when nothing is unresolved.
 */
export function formatWarnings(entries: readonly WarningEntry[]): string[] {
	const lines: string[] = [];
	for (const severity of ORDER)
		for (const entry of entries) {
			if (entry.resolved || entry.severity !== severity) continue;
			lines.push(`${MARK[severity]} ${entry.title}`);
			for (const line of entry.detail) lines.push(`    ${line}`);
			const fix = entry.fix?.command ?? entry.fix?.url;
			if (fix) lines.push(`    Fix: ${fix}`);
		}
	return lines;
}
