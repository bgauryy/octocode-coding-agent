import { eastAsianWidth } from "get-east-asian-width";
import { ansiCodeLength } from "../ansi.ts";
import { graphemeSegmenter, graphemeWidth } from "./grapheme.ts";

const WIDTH_CACHE_SIZE = 512;
const WIDTH_CACHE_MIN_LENGTH = 24;
const WIDTH_CACHE_MAX_LENGTH = 1024;
const widthCache = new Map<string, number>();

/** Drop every cached width: the rows measured at a size that no longer applies will not be asked about again. */
export function clearWidthCache(): void {
	widthCache.clear();
}

function rememberWidth(str: string, width: number): void {
	if (str.length > WIDTH_CACHE_MAX_LENGTH) return;
	if (widthCache.size >= WIDTH_CACHE_SIZE) widthCache.clear();
	widthCache.set(str, width);
}

/** Calculate the visible width of a string in terminal columns. */
export function visibleWidth(str: string): number {
	if (str.length === 0) return 0;

	const cacheable = str.length >= WIDTH_CACHE_MIN_LENGTH;
	if (cacheable) {
		const cached = widthCache.get(str);
		if (cached !== undefined) return cached;
	}

	const asciiWidth = asciiVisibleWidth(str);
	if (asciiWidth !== -1) {
		if (cacheable) rememberWidth(str, asciiWidth);
		return asciiWidth;
	}

	if (str.length === 1) {
		const single = standaloneWidth(str.charCodeAt(0));
		if (single !== -1) return single;
	}

	if (!cacheable) {
		const cached = widthCache.get(str);
		if (cached !== undefined) return cached;
	}

	let clean = str;
	if (str.includes("\t")) clean = clean.replace(/\t/g, "   ");
	let escapeIndex = clean.indexOf("\x1b");
	if (escapeIndex !== -1) {
		let stripped = "";
		let copyFrom = 0;
		while (escapeIndex !== -1) {
			const length = ansiCodeLength(clean, escapeIndex);
			if (length > 0) {
				stripped += clean.slice(copyFrom, escapeIndex);
				escapeIndex += length;
				copyFrom = escapeIndex;
			} else {
				escapeIndex++;
			}
			escapeIndex = clean.indexOf("\x1b", escapeIndex);
		}
		clean = stripped + clean.slice(copyFrom);
	}

	let width = 0;
	let i = 0;
	while (i < clean.length) {
		const single = singleCharWidth(clean, i);
		if (single !== -1) {
			width += single;
			i++;
			continue;
		}
		const end = segmentedRunEnd(clean, i);
		width += segmentedRun(clean.slice(i, end)).width;
		i = end;
	}

	rememberWidth(str, width);
	return width;
}

function asciiVisibleWidth(str: string): number {
	let width = 0;
	let i = 0;
	while (i < str.length) {
		const code = str.charCodeAt(i);
		if (code >= 0x20 && code <= 0x7e) {
			width++;
			i++;
		} else if (code === 0x09) {
			width += 3;
			i++;
		} else if (code === 0x1b) {
			const length = ansiCodeLength(str, i);
			if (length === 0) return -1;
			i += length;
		} else {
			return -1;
		}
	}
	return width;
}

const STANDALONE_RANGES: ReadonlyArray<readonly [number, number]> = [
	[0x00a0, 0x00ac],
	[0x00ae, 0x02ff],
	[0x0370, 0x0482],
	[0x048a, 0x052f],
	[0x2010, 0x2027],
	[0x2030, 0x205e],
	[0x2070, 0x20cf],
	[0x2100, 0x2bff],
	[0x2e00, 0x2fff],
];
const standaloneWidths = new Int8Array(0x3000);

function isStandaloneBelowCjk(code: number): boolean {
	for (const [from, to] of STANDALONE_RANGES) {
		if (code < from) return false;
		if (code <= to) return true;
	}
	return false;
}

function standaloneWidth(code: number): number {
	if (code >= 0x20 && code <= 0x7e) return 1;
	if (code < 0x3000) {
		const known = standaloneWidths[code];
		if (known !== 0) return known - 2;
		const width = isStandaloneBelowCjk(code) ? graphemeWidth(String.fromCharCode(code)) : -1;
		standaloneWidths[code] = width + 2;
		return width;
	}
	if (
		(code >= 0x4e00 && code <= 0x9fff) ||
		(code >= 0x3041 && code <= 0x3096) ||
		(code >= 0x309b && code <= 0x30ff) ||
		(code >= 0x3400 && code <= 0x4dbf) ||
		(code >= 0xac00 && code <= 0xd7a3) ||
		(code >= 0xff01 && code <= 0xff60) ||
		(code >= 0xffe0 && code <= 0xffe6)
	)
		return 2;
	if ((code >= 0x3000 && code <= 0x3029) || (code >= 0x3030 && code <= 0x3040) || code === 0x3097 || code === 0x3098)
		return eastAsianWidth(code);
	return -1;
}

function singleCharWidth(text: string, i: number): number {
	const width = standaloneWidth(text.charCodeAt(i));
	if (width === -1 || i + 1 === text.length || standaloneWidth(text.charCodeAt(i + 1)) !== -1) return width;
	return -1;
}

function segmentedRunEnd(text: string, start: number): number {
	for (let j = start + 1; j < text.length; j++) {
		if (standaloneWidth(text.charCodeAt(j)) === -1) continue;
		if (j + 1 === text.length || standaloneWidth(text.charCodeAt(j + 1)) !== -1) return j + 1;
	}
	return text.length;
}

interface SegmentedRun {
	readonly segments: readonly string[];
	readonly width: number;
}

const RUN_CACHE_SIZE = 1024;
const RUN_CACHE_MAX_LENGTH = 64;
const runCache = new Map<string, SegmentedRun>();

function segmentedRun(run: string): SegmentedRun {
	const cached = runCache.get(run);
	if (cached) return cached;
	const segments: string[] = [];
	let width = 0;
	for (const { segment } of graphemeSegmenter.segment(run)) {
		segments.push(segment);
		width += graphemeWidth(segment);
	}
	const result = { segments, width };
	if (run.length <= RUN_CACHE_MAX_LENGTH) {
		if (runCache.size >= RUN_CACHE_SIZE) runCache.clear();
		runCache.set(run, result);
	}
	return result;
}

/** The grapheme clusters of `text`, as `Intl.Segmenter` splits them, segmenting only the runs that need it. */
export function* graphemeSegments(text: string): Generator<string> {
	let i = 0;
	while (i < text.length) {
		if (singleCharWidth(text, i) !== -1) {
			yield text[i];
			i++;
			continue;
		}
		const end = segmentedRunEnd(text, i);
		yield* segmentedRun(text.slice(i, end)).segments;
		i = end;
	}
}
