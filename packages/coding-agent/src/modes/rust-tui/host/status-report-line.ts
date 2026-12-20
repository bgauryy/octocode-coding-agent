import { GLYPH } from "@octocodeai/octocode-tui";
import { sanitizeTerminalText } from "@octocodeai/octocode-common/sanitize";

/** A status key as a reader names it: `octocode-backlog` reads `backlog`; the `octocode-` prefix is the owner's. */
const statusLabel = (key: string): string =>
	sanitizeTerminalText(key)
		.replace(/\s+/g, " ")
		.trim()
		.replace(/^octocode-/, "");

/** Leading severity glyphs and variation selectors stripped from alert text before prepending the canonical mark. */
const LEADING_SEVERITY_GLYPH = /^(?:[▲⚠✗✓!][\uFE0E\uFE0F]*\s*)+/u;

/**
 * One status as a line: the mark and word of its state (`⚠`, `✗`) in its tone, then its label and text. A text that
 * names itself (`⏵⏵ permission: full`) is not labelled again.
 */
export function statusReportLine(key: string, entry: { text: string; tone?: string }): string {
	// The word as well as the mark, so the severity survives copying, screen readers and terminals without colour.
	const mark =
		entry.tone === "error" ? `${GLYPH.failed} ERROR · ` : entry.tone === "warning" ? `${GLYPH.warning} WARNING · ` : "";
	const rawText = sanitizeTerminalText(entry.text);
	const text = mark ? rawText.replace(LEADING_SEVERITY_GLYPH, "") : rawText;
	const label = statusLabel(key);
	const named = text.toLowerCase().includes(`${label.toLowerCase()}:`);
	return `${mark}${named || !label ? "" : `${label}: `}${text}`;
}
