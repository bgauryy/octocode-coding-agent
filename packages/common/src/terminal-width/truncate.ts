import { ansiCodeLength, extractAnsiCode } from "../ansi.ts";
import { getActiveOsc8Close } from "./ansi-tracker.ts";
import { graphemeWidth, isPrintableAscii } from "./grapheme.ts";
import { graphemeSegments, visibleWidth } from "./visible-width.ts";

function truncateFragmentToWidth(text: string, maxWidth: number): { text: string; width: number } {
	if (maxWidth <= 0 || text.length === 0) return { text: "", width: 0 };

	if (isPrintableAscii(text)) {
		const clipped = text.slice(0, maxWidth);
		return { text: clipped, width: clipped.length };
	}

	const hasAnsi = text.includes("\x1b");
	const hasTabs = text.includes("\t");
	if (!hasAnsi && !hasTabs) {
		let result = "";
		let width = 0;
		for (const segment of graphemeSegments(text)) {
			const w = graphemeWidth(segment);
			if (width + w > maxWidth) break;
			result += segment;
			width += w;
		}
		return { text: result, width };
	}

	let result = "";
	let width = 0;
	let i = 0;
	let pendingAnsi = "";

	while (i < text.length) {
		const ansi = extractAnsiCode(text, i);
		if (ansi) {
			pendingAnsi += ansi.code;
			i += ansi.length;
			continue;
		}

		if (text[i] === "\t") {
			if (width + 3 > maxWidth) break;
			if (pendingAnsi) {
				result += pendingAnsi;
				pendingAnsi = "";
			}
			result += "\t";
			width += 3;
			i++;
			continue;
		}

		const end = plainRunEnd(text, i);
		for (const segment of graphemeSegments(text.slice(i, end))) {
			const w = graphemeWidth(segment);
			if (width + w > maxWidth) return { text: result, width };
			if (pendingAnsi) {
				result += pendingAnsi;
				pendingAnsi = "";
			}
			result += segment;
			width += w;
		}
		i = end;
	}

	return { text: result, width };
}

function isPrintableAsciiCode(code: number): boolean {
	return code >= 0x20 && code <= 0x7e;
}

const ASCII_STRETCH = 8;

function asciiStretch(text: string, start: number): boolean {
	const end = Math.min(text.length, start + ASCII_STRETCH);
	for (let i = start; i < end; i++) if (!isPrintableAsciiCode(text.charCodeAt(i))) return false;
	return true;
}

function isPrintableAsciiPrefix(text: string, length: number): boolean {
	const end = Math.min(text.length, length);
	for (let i = 0; i < end; i++) if (!isPrintableAsciiCode(text.charCodeAt(i))) return false;
	return true;
}

function plainRunEnd(text: string, start: number): number {
	const tab = text.indexOf("\t", start);
	const limit = tab === -1 ? text.length : tab;
	let pos = start;
	while (pos < limit) {
		const esc = text.indexOf("\x1b", pos);
		if (esc === -1 || esc >= limit) return limit;
		if (ansiCodeLength(text, esc) > 0) return esc;
		pos = esc + 1;
	}
	return limit;
}

function finalizeTruncatedResult(
	prefix: string,
	prefixWidth: number,
	ellipsis: string,
	ellipsisWidth: number,
	maxWidth: number,
	pad: boolean,
): string {
	const reset = "\x1b[0m";
	const hyperlinkClose = getActiveOsc8Close(prefix);
	const totalWidth = prefixWidth + ellipsisWidth;
	const result =
		ellipsis.length > 0
			? `${prefix}${hyperlinkClose}${reset}${ellipsis}${reset}`
			: `${prefix}${hyperlinkClose}${reset}`;
	return pad ? result + " ".repeat(Math.max(0, maxWidth - totalWidth)) : result;
}

/**
 * `text` padded with spaces to `width` terminal columns (wide characters count 2, ANSI codes 0): on the right, or on
 * the left with `align: "right"`. Text already as wide or wider comes back unchanged; cut it with `truncateToWidth`.
 */
export function padToWidth(text: string, width: number, align: "left" | "right" = "left"): string {
	const padding = " ".repeat(Math.max(0, Math.floor(width) - visibleWidth(text)));
	return align === "right" ? padding + text : text + padding;
}

/**
 * Truncate text to fit within a maximum visible width, adding ellipsis if needed.
 * Optionally pad with spaces to reach exactly maxWidth.
 */
export function truncateToWidth(text: string, maxWidth: number, ellipsis: string = "…", pad: boolean = false): string {
	if (maxWidth <= 0) return "";
	if (text.length === 0) return pad ? " ".repeat(maxWidth) : "";

	const ellipsisWidth = visibleWidth(ellipsis);
	if (ellipsisWidth >= maxWidth) {
		const textWidth = visibleWidth(text);
		if (textWidth <= maxWidth) return pad ? text + " ".repeat(maxWidth - textWidth) : text;

		const clippedEllipsis = truncateFragmentToWidth(ellipsis, maxWidth);
		if (clippedEllipsis.width === 0) return pad ? " ".repeat(maxWidth) : "";
		return finalizeTruncatedResult("", 0, clippedEllipsis.text, clippedEllipsis.width, maxWidth, pad);
	}

	if (isPrintableAsciiPrefix(text, maxWidth + 1)) {
		if (text.length <= maxWidth) return pad ? text + " ".repeat(maxWidth - text.length) : text;
		const targetWidth = maxWidth - ellipsisWidth;
		return finalizeTruncatedResult(text.slice(0, targetWidth), targetWidth, ellipsis, ellipsisWidth, maxWidth, pad);
	}

	const targetWidth = maxWidth - ellipsisWidth;
	let result = "";
	let pendingAnsi = "";
	let visibleSoFar = 0;
	let keptWidth = 0;
	let keepContiguousPrefix = true;
	let overflowed = false;
	const take = (segment: string, width: number): boolean => {
		if (keepContiguousPrefix && keptWidth + width <= targetWidth) {
			result += pendingAnsi + segment;
			pendingAnsi = "";
			keptWidth += width;
		} else {
			keepContiguousPrefix = false;
			pendingAnsi = "";
		}
		visibleSoFar += width;
		overflowed = visibleSoFar > maxWidth;
		return !overflowed;
	};

	let i = 0;
	while (i < text.length && !overflowed) {
		const code = text.charCodeAt(i);
		if (code === 0x1b) {
			const length = ansiCodeLength(text, i);
			if (length > 0) {
				pendingAnsi += text.substring(i, i + length);
				i += length;
				continue;
			}
		}
		if (code === 0x09) {
			take("\t", 3);
			i++;
			continue;
		}
		const limit = Math.min(text.length, i + maxWidth - visibleSoFar + 1);
		let end = i;
		while (end < limit && isPrintableAsciiCode(text.charCodeAt(end))) end++;
		if (end > i && end < text.length && text.charCodeAt(end) >= 0x80) end--;
		if (end > i) {
			const count = end - i;
			const keep = keepContiguousPrefix ? Math.max(0, Math.min(count, targetWidth - keptWidth)) : 0;
			if (keep > 0) {
				result += pendingAnsi + text.slice(i, i + keep);
				pendingAnsi = "";
				keptWidth += keep;
			}
			if (keep < count) {
				keepContiguousPrefix = false;
				pendingAnsi = "";
			}
			visibleSoFar += count;
			overflowed = visibleSoFar > maxWidth;
			i = end;
			continue;
		}
		end = i + 1;
		while (end < text.length) {
			const next = text.charCodeAt(end);
			if (next === 0x09 || (next === 0x1b && ansiCodeLength(text, end) > 0)) break;
			if (isPrintableAsciiCode(next) && asciiStretch(text, end)) break;
			end++;
		}
		for (const segment of graphemeSegments(text.slice(i, end))) {
			if (!take(segment, graphemeWidth(segment))) break;
		}
		i = end;
	}
	if (!overflowed && i >= text.length) {
		return pad ? text + " ".repeat(Math.max(0, maxWidth - visibleSoFar)) : text;
	}

	return finalizeTruncatedResult(result, keptWidth, ellipsis, ellipsisWidth, maxWidth, pad);
}
