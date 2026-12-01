/** Host-free terminal text width, truncation, padding and ANSI-aware wrapping. */

import { eastAsianWidth } from "get-east-asian-width";
import { ansiCodeLength, extractAnsiCode, stripTerminalSequences } from "./ansi.ts";

export { ansiCodeLength, extractAnsiCode, stripTerminalSequences };

// ---- ansi-tracker.ts

type Osc8Terminator = "\x07" | "\x1b\\";

interface ActiveHyperlink {
	params: string;
	url: string;
	terminator: Osc8Terminator;
}

function parseOsc8Hyperlink(ansiCode: string): ActiveHyperlink | null | undefined {
	if (!ansiCode.startsWith("\x1b]8;")) {
		return undefined;
	}

	const terminator: Osc8Terminator = ansiCode.endsWith("\x07") ? "\x07" : "\x1b\\";
	const body = ansiCode.slice(4, terminator === "\x07" ? -1 : -2);
	const separatorIndex = body.indexOf(";");
	if (separatorIndex === -1) {
		return undefined;
	}

	const params = body.slice(0, separatorIndex);
	const url = body.slice(separatorIndex + 1);
	if (!url) {
		return null;
	}
	return { params, url, terminator };
}

function formatOsc8Hyperlink(hyperlink: ActiveHyperlink): string {
	return `\x1b]8;${hyperlink.params};${hyperlink.url}${hyperlink.terminator}`;
}

function formatOsc8Close(terminator: Osc8Terminator): string {
	return `\x1b]8;;${terminator}`;
}

export function getActiveOsc8Close(prefix: string): string {
	if (!prefix.includes("\x1b]8;")) {
		return "";
	}

	let activeHyperlink: ActiveHyperlink | null = null;
	let i = 0;
	while (i < prefix.length) {
		const ansi = extractAnsiCode(prefix, i);
		if (ansi) {
			const hyperlink = parseOsc8Hyperlink(ansi.code);
			if (hyperlink !== undefined) {
				activeHyperlink = hyperlink;
			}
			i += ansi.length;
		} else {
			i++;
		}
	}
	return activeHyperlink ? formatOsc8Close(activeHyperlink.terminator) : "";
}

/**
 * SGR parameter lists by code. Styled output repeats a handful of codes thousands of times, and matching and splitting
 * each occurrence was most of what tracking cost while wrapping. A bare reset (`ESC[m`) is `["0"]`.
 */
const sgrParameterCache = new Map<string, readonly string[] | null>();
const SGR_PARAMETER_CACHE_LIMIT = 512;

function sgrParameters(ansiCode: string): readonly string[] | null {
	const known = sgrParameterCache.get(ansiCode);
	if (known !== undefined) return known;
	// Extract the parameters between \x1b[ and m; they can be semicolon-separated.
	const match = ansiCode.match(/\x1b\[([\d;]*)m/);
	const parts = match ? (match[1] === "" ? ["0"] : match[1].split(";")) : null;
	if (sgrParameterCache.size >= SGR_PARAMETER_CACHE_LIMIT) sgrParameterCache.clear();
	sgrParameterCache.set(ansiCode, parts);
	return parts;
}

/**
 * Track active ANSI SGR codes to preserve styling across line breaks.
 */
export class AnsiCodeTracker {
	// Track individual attributes separately so we can reset them specifically
	private bold = false;
	private dim = false;
	private italic = false;
	private underline = false;
	private blink = false;
	private inverse = false;
	private hidden = false;
	private strikethrough = false;
	private fgColor: string | null = null; // Stores the full code like "31" or "38;5;240"
	private bgColor: string | null = null; // Stores the full code like "41" or "48;5;240"
	private activeHyperlink: ActiveHyperlink | null = null;

	process(ansiCode: string): void {
		// OSC 8 hyperlink: \x1b]8;;<url>\x1b\\ (open) or \x1b]8;;\x1b\\ (close).
		// Preserve the original terminator because some terminals only make BEL-terminated
		// links clickable. OAuth login URLs use BEL, so reopening wrapped lines with ST
		// made only the first physical line clickable in those terminals.
		const hyperlink = parseOsc8Hyperlink(ansiCode);
		if (hyperlink !== undefined) {
			this.activeHyperlink = hyperlink;
			return;
		}

		if (!ansiCode.endsWith("m")) {
			return;
		}

		const parts = sgrParameters(ansiCode);
		if (!parts) return;
		let i = 0;
		while (i < parts.length) {
			const code = Number.parseInt(parts[i], 10);

			// Handle 256-color and RGB codes which consume multiple parameters
			if (code === 38 || code === 48) {
				// 38;5;N (256 color fg) or 38;2;R;G;B (RGB fg)
				// 48;5;N (256 color bg) or 48;2;R;G;B (RGB bg)
				if (parts[i + 1] === "5" && parts[i + 2] !== undefined) {
					// 256 color: 38;5;N or 48;5;N
					const colorCode = `${parts[i]};${parts[i + 1]};${parts[i + 2]}`;
					if (code === 38) {
						this.fgColor = colorCode;
					} else {
						this.bgColor = colorCode;
					}
					i += 3;
					continue;
				} else if (parts[i + 1] === "2" && parts[i + 4] !== undefined) {
					// RGB color: 38;2;R;G;B or 48;2;R;G;B
					const colorCode = `${parts[i]};${parts[i + 1]};${parts[i + 2]};${parts[i + 3]};${parts[i + 4]}`;
					if (code === 38) {
						this.fgColor = colorCode;
					} else {
						this.bgColor = colorCode;
					}
					i += 5;
					continue;
				}
			}

			// Standard SGR codes
			switch (code) {
				case 0:
					this.reset();
					break;
				case 1:
					this.bold = true;
					break;
				case 2:
					this.dim = true;
					break;
				case 3:
					this.italic = true;
					break;
				case 4:
					this.underline = true;
					break;
				case 5:
					this.blink = true;
					break;
				case 7:
					this.inverse = true;
					break;
				case 8:
					this.hidden = true;
					break;
				case 9:
					this.strikethrough = true;
					break;
				case 21:
					this.bold = false;
					break; // Some terminals
				case 22:
					this.bold = false;
					this.dim = false;
					break;
				case 23:
					this.italic = false;
					break;
				case 24:
					this.underline = false;
					break;
				case 25:
					this.blink = false;
					break;
				case 27:
					this.inverse = false;
					break;
				case 28:
					this.hidden = false;
					break;
				case 29:
					this.strikethrough = false;
					break;
				case 39:
					this.fgColor = null;
					break; // Default fg
				case 49:
					this.bgColor = null;
					break; // Default bg
				default:
					// Standard foreground colors 30-37, 90-97
					if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97)) {
						this.fgColor = String(code);
					}
					// Standard background colors 40-47, 100-107
					else if ((code >= 40 && code <= 47) || (code >= 100 && code <= 107)) {
						this.bgColor = String(code);
					}
					break;
			}
			i++;
		}
	}

	private reset(): void {
		this.bold = false;
		this.dim = false;
		this.italic = false;
		this.underline = false;
		this.blink = false;
		this.inverse = false;
		this.hidden = false;
		this.strikethrough = false;
		this.fgColor = null;
		this.bgColor = null;
		// SGR reset does not affect OSC 8 hyperlink state
	}

	/** Clear all state for reuse. */
	clear(): void {
		this.reset();
		this.activeHyperlink = null;
	}

	getActiveCodes(): string {
		const codes: string[] = [];
		if (this.bold) codes.push("1");
		if (this.dim) codes.push("2");
		if (this.italic) codes.push("3");
		if (this.underline) codes.push("4");
		if (this.blink) codes.push("5");
		if (this.inverse) codes.push("7");
		if (this.hidden) codes.push("8");
		if (this.strikethrough) codes.push("9");
		if (this.fgColor) codes.push(this.fgColor);
		if (this.bgColor) codes.push(this.bgColor);

		let result = codes.length > 0 ? `\x1b[${codes.join(";")}m` : "";
		if (this.activeHyperlink) {
			result += formatOsc8Hyperlink(this.activeHyperlink);
		}
		return result;
	}

	getActiveBackgroundCode(): string {
		return this.bgColor ? `\x1b[${this.bgColor}m` : "";
	}

	/** Sequences that turn off exactly the attributes still active, leaving every other style untouched. */
	getCloseCodes(): string {
		const codes: string[] = [];
		if (this.bold || this.dim) codes.push("22");
		if (this.italic) codes.push("23");
		if (this.underline) codes.push("24");
		if (this.blink) codes.push("25");
		if (this.inverse) codes.push("27");
		if (this.hidden) codes.push("28");
		if (this.strikethrough) codes.push("29");
		if (this.fgColor) codes.push("39");
		if (this.bgColor) codes.push("49");
		let result = codes.length > 0 ? `\x1b[${codes.join(";")}m` : "";
		if (this.activeHyperlink) result += formatOsc8Close(this.activeHyperlink.terminator);
		return result;
	}

	hasActiveCodes(): boolean {
		return (
			this.bold ||
			this.dim ||
			this.italic ||
			this.underline ||
			this.blink ||
			this.inverse ||
			this.hidden ||
			this.strikethrough ||
			this.fgColor !== null ||
			this.bgColor !== null ||
			this.activeHyperlink !== null
		);
	}

	/**
	 * Get reset codes for attributes that need to be turned off at line end.
	 * Underline must be closed to prevent bleeding into padding.
	 * Active OSC 8 hyperlinks must be closed and re-opened on the next line.
	 * Returns empty string if no attributes need closing.
	 */
	getLineEndReset(): string {
		let result = "";
		if (this.underline) {
			result += "\x1b[24m"; // Underline off only
		}
		if (this.activeHyperlink) {
			result += formatOsc8Close(this.activeHyperlink.terminator); // Re-opened at line start via getActiveCodes()
		}
		return result;
	}
}

export function updateTrackerFromText(text: string, tracker: AnsiCodeTracker): void {
	let i = text.indexOf("\x1b");
	while (i !== -1) {
		const length = ansiCodeLength(text, i);
		if (length > 0) {
			tracker.process(text.substring(i, i + length));
			i += length;
		} else {
			i++;
		}
		i = text.indexOf("\x1b", i);
	}
}

/**
 * The sequence that closes whatever styles `text` leaves open (a clipped slice, say), and nothing else. Unlike a full
 * reset (`\x1b[0m`) it keeps the styles the text was never given, such as the background of a surrounding row.
 */
export function closeOpenStyles(text: string): string {
	const tracker = new AnsiCodeTracker();
	updateTrackerFromText(text, tracker);
	return tracker.getCloseCodes();
}

/** Return only the background color active at the end of an ANSI-styled string. */
export function getActiveBackgroundAnsi(text: string): string {
	const tracker = new AnsiCodeTracker();
	updateTrackerFromText(text, tracker);
	return tracker.getActiveBackgroundCode();
}

// ---- width.ts

/**
 * An `Intl.Segmenter` made on first use. The first segmenter a process makes loads ICU's break data (about 10 ms), so
 * none is made while modules load; one shared instance per granularity serves every caller.
 */
function lazySegmenter(granularity: "grapheme" | "word"): Intl.Segmenter {
	let segmenter: Intl.Segmenter | undefined;
	const get = (): Intl.Segmenter => (segmenter ??= new Intl.Segmenter(undefined, { granularity }));
	return { segment: (input) => get().segment(input), resolvedOptions: () => get().resolvedOptions() };
}

export const graphemeSegmenter: Intl.Segmenter = lazySegmenter("grapheme");
const wordSegmenter = lazySegmenter("word");

/** The shared grapheme segmenter. */
export function getGraphemeSegmenter(): Intl.Segmenter {
	return graphemeSegmenter;
}

/** The shared word segmenter. */
export function getWordSegmenter(): Intl.Segmenter {
	return wordSegmenter;
}

/**
 * Check if a grapheme cluster (after segmentation) could possibly be an RGI emoji.
 * This is a fast heuristic to avoid the expensive rgiEmojiRegex test.
 * The tested Unicode blocks are deliberately broad to account for future
 * Unicode additions.
 */
function couldBeEmoji(segment: string): boolean {
	const cp = segment.codePointAt(0)!;
	return (
		(cp >= 0x1f000 && cp <= 0x1fbff) || // Emoji and Pictograph
		(cp >= 0x2300 && cp <= 0x23ff) || // Misc technical
		(cp >= 0x2600 && cp <= 0x27bf) || // Misc symbols, dingbats
		(cp >= 0x2b50 && cp <= 0x2b55) || // Specific stars/circles
		segment.includes("\uFE0F") || // Contains VS16 (emoji presentation selector)
		segment.length > 2 // Multi-codepoint sequences (ZWJ, skin tones, etc.)
	);
}

// Regexes for character classification (same as string-width library)
const zeroWidthRegex = /^(?:\p{Default_Ignorable_Code_Point}|\p{Control}|\p{Mark}|\p{Surrogate})+$/v;
const leadingNonPrintingRegex = /^[\p{Default_Ignorable_Code_Point}\p{Control}\p{Format}\p{Mark}\p{Surrogate}]+/v;
const nonPrintingCharRegex = /^(?:\p{Default_Ignorable_Code_Point}|\p{Control}|\p{Format}|\p{Mark}|\p{Surrogate})$/v;
const markCharRegex = /^\p{Mark}$/v;
// Marks that terminals allocate cells for when attached to a base character.
// This includes Unicode spacing marks and non-spacing exceptions in legacy wcwidth tables.
const terminalSpacingMarkRegex =
	/^(?:[\p{Spacing_Mark}--[\u1734\u302E\u302F]]|[\u065F\u0F7F\u102B\u102C\u1031\u1033-\u1035\u1038\u103A-\u103E])+$/v;
// Made on first use, like the segmenters.
let rgiEmojiRegex: RegExp | undefined;
const isRgiEmoji = (segment: string): boolean => (rgiEmojiRegex ??= /^\p{RGI_Emoji}$/v).test(segment);

/**
 * Widths of strings measured recently. A row is measured again by the passes that handle it one after the other
 * (wrapping, padding, framing, finishing), so the same string is asked about again within a short span: a small cache
 * answers those. It starts over when full rather than evicting one entry per insert: a long result measured row by row
 * never repeats a row, and evicting for each of them cost several times the measuring. Strings of
 * `WIDTH_CACHE_MIN_LENGTH` or more are kept; shorter ASCII strings cost less to scan than to look up, shorter
 * non-ASCII strings are kept anyway (segmenting is slow). Strings over `WIDTH_CACHE_MAX_LENGTH` are not kept, which
 * bounds the cache's memory.
 */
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

export function isPrintableAscii(str: string): boolean {
	for (let i = 0; i < str.length; i++) {
		const code = str.charCodeAt(i);
		if (code < 0x20 || code > 0x7e) {
			return false;
		}
	}
	return true;
}

/**
 * Calculate the terminal width of a single grapheme cluster.
 * Based on code from the string-width library, but includes a possible-emoji
 * check to avoid running the RGI_Emoji regex unnecessarily.
 */
export function graphemeWidth(segment: string): number {
	if (segment.length === 1) {
		const code = segment.charCodeAt(0);
		if (code >= 0x20 && code <= 0x7e) return 1;
		if (code === 0x09) return 3;
	}

	// Some marks occupy cells even without a base character.
	if (terminalSpacingMarkRegex.test(segment)) {
		// oxlint-disable-next-line typescript/no-misused-spread -- counts code points inside one grapheme on purpose
		return [...segment].length;
	}

	if (zeroWidthRegex.test(segment)) {
		return 0;
	}

	// Emoji check with pre-filter
	if (couldBeEmoji(segment) && isRgiEmoji(segment)) {
		return 2;
	}

	// Get base visible codepoint
	const base = segment.replace(leadingNonPrintingRegex, "");
	const cp = base.codePointAt(0);
	if (cp === undefined) {
		return 0;
	}

	// Regional indicator symbols (U+1F1E6..U+1F1FF) are often rendered as
	// full-width emoji in terminals, even when isolated during streaming.
	// Keep width conservative (2) to avoid terminal auto-wrap drift artifacts.
	if (cp >= 0x1f1e6 && cp <= 0x1f1ff) {
		return 2;
	}

	let width = eastAsianWidth(cp);

	// Intl.Segmenter can group multiple terminal-spacing code points into one
	// grapheme. Count trailing visible code points that terminals may allocate
	// cells for: Indic consonants after marks, halfwidth/fullwidth forms, and
	// Thai/Lao AM vowels.
	let followsMark = false;
	// oxlint-disable-next-line typescript/no-misused-spread -- walks code points inside one grapheme on purpose
	const chars = [...base];
	for (const char of chars.slice(1)) {
		if (terminalSpacingMarkRegex.test(char)) {
			width += 1;
			followsMark = false;
		} else if (markCharRegex.test(char)) {
			followsMark = true;
		} else if (!nonPrintingCharRegex.test(char)) {
			const c = char.codePointAt(0)!;
			if (followsMark || (c >= 0xff00 && c <= 0xffef)) {
				// halfwidth + fullwidth forms
				width += eastAsianWidth(c);
			} else if (c === 0x0e33 || c === 0x0eb3) {
				width += 1;
			}
			followsMark = false;
		}
	}

	return width;
}

/**
 * Calculate the visible width of a string in terminal columns.
 */
export function visibleWidth(str: string): number {
	if (str.length === 0) {
		return 0;
	}

	const cacheable = str.length >= WIDTH_CACHE_MIN_LENGTH;
	if (cacheable) {
		const cached = widthCache.get(str);
		if (cached !== undefined) return cached;
	}

	// Fast path: printable ASCII, tabs, and ANSI escape sequences. Styled lines take this path, so
	// re-rendering after a theme change does not run grapheme segmentation on every line.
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

	// Normalize: tabs to 3 spaces, strip ANSI escape codes
	let clean = str;
	if (str.includes("\t")) {
		clean = clean.replace(/\t/g, "   ");
	}
	let escapeIndex = clean.indexOf("\x1b");
	if (escapeIndex !== -1) {
		// Strip supported ANSI/OSC/APC escape sequences in one pass.
		// This covers CSI styling/cursor codes, OSC hyperlinks and prompt markers,
		// and APC sequences like CURSOR_MARKER.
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

/**
 * Width of a string made of printable ASCII, tabs, and ANSI escape sequences, or -1 if it contains
 * anything else. Matches `visibleWidth` for those strings without allocating.
 */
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

/**
 * Symbols and letters below U+3000 that are a grapheme of their own whatever text surrounds them (Grapheme_Cluster_Break
 * Other: no mark, joiner, format or control character, Prepend or Hangul jamo among them): Latin-1 to IPA without the
 * soft hyphen, Greek and Cyrillic without the combining marks, general punctuation without the zero-width, bidi and
 * line-separator characters, and the symbol blocks from super- and subscripts through CJK radicals (arrows, box
 * drawing, blocks, shapes, dingbats, braille). `test/width-standalone.test.ts` checks every one against the segmenter.
 */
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
/** `standaloneWidth` of each code unit below U+3000 plus two (-1 for one that is not standalone), filled on first use; 0 is not yet known. */
const standaloneWidths = new Int8Array(0x3000);

function isStandaloneBelowCjk(code: number): boolean {
	for (const [from, to] of STANDALONE_RANGES) {
		if (code < from) return false;
		if (code <= to) return true;
	}
	return false;
}

/**
 * Width of a code unit that is a grapheme of its own whatever text surrounds it, -1 for any other: printable ASCII,
 * `STANDALONE_RANGES`, and the CJK, kana, Hangul syllable and fullwidth characters, none of which is a mark, a joiner or
 * a surrogate. Two such characters in a row always have a grapheme break between them (no Prepend or CR among them), so
 * text made of them needs no segmenter, which costs most of the time of measuring and wrapping such text. A width is
 * the one `graphemeWidth` gives the character alone, so it matches the segmenting path.
 */
function standaloneWidth(code: number): number {
	if (code >= 0x20 && code <= 0x7e) return 1;
	if (code < 0x3000) {
		const known = standaloneWidths[code];
		if (known !== 0) return known - 2;
		const width = isStandaloneBelowCjk(code) ? graphemeWidth(String.fromCharCode(code)) : -1;
		standaloneWidths[code] = width + 2;
		return width;
	}
	// East Asian Width Wide or Fullwidth throughout.
	if (
		(code >= 0x4e00 && code <= 0x9fff) || // CJK unified ideographs
		(code >= 0x3041 && code <= 0x3096) || // Hiragana
		(code >= 0x309b && code <= 0x30ff) || // Katakana
		(code >= 0x3400 && code <= 0x4dbf) || // CJK extension A
		(code >= 0xac00 && code <= 0xd7a3) || // Hangul syllables
		(code >= 0xff01 && code <= 0xff60) || // fullwidth forms
		(code >= 0xffe0 && code <= 0xffe6)
	)
		return 2;
	// CJK symbols and punctuation without the tone marks, and unassigned kana before the combining sound marks: these
	// widths vary.
	if ((code >= 0x3000 && code <= 0x3029) || (code >= 0x3030 && code <= 0x3040) || code === 0x3097 || code === 0x3098)
		return eastAsianWidth(code);
	return -1;
}

/** Width of the code unit at `i` when it is a grapheme of its own here: standalone, and so is the next one. */
function singleCharWidth(text: string, i: number): number {
	const width = standaloneWidth(text.charCodeAt(i));
	if (width === -1 || i + 1 === text.length || standaloneWidth(text.charCodeAt(i + 1)) !== -1) return width;
	return -1;
}

/**
 * End of the run from `start` that needs the segmenter: up to and including the first standalone character followed by
 * another standalone character or the end of the text, where a grapheme break is certain. The character before `start`
 * is standalone and so is `start`'s own, or `start` is where a previous run ended, so a break precedes `start` too.
 */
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

/**
 * Runs segmented recently. Each `Intl.Segmenter` call has a fixed cost larger than segmenting a short run, and the same
 * runs (an emoji and the space after it, an accented word) recur across the rows of a transcript. Bounded like
 * `widthCache`: it starts over when full, and long runs are not kept.
 */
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

// ---- chars.ts
export const cjkBreakRegex =
	/[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}\p{Script_Extensions=Bopomofo}]/u;

// CJK letters remain part of words and paths; only punctuation can separate prose from completions.
const cjkPunctuationRegex = new RegExp(
	`(?:(?=\\p{Punctuation})${cjkBreakRegex.source}|[，．：；！？（）［］｛｝“”‘’…—])`,
	"u",
);
export const autocompleteSeparatorRegex = new RegExp(`(?:\\s|${cjkPunctuationRegex.source})`, "u");
export const autocompleteBoundaryRegex = new RegExp(`(?:^|${autocompleteSeparatorRegex.source})`, "u");

export const PUNCTUATION_REGEX = /[(){}[\]<>.,;:'"!?+\-=*/\\|&%^$#@~`]/;

// C0 controls, DEL and C1 controls: code points a terminal may read as the start of a control sequence.
const CONTROL_CHARACTER_REGEX = /[\x00-\x1f\x7f-\x9f]/;
const CONTROL_CHARACTERS_REGEX = /[\x00-\x1f\x7f-\x9f]/g;

/** Whether text holds a C0, DEL or C1 control character, so writing it to the terminal could start an escape sequence. */
export function hasControlCharacter(text: string): boolean {
	return CONTROL_CHARACTER_REGEX.test(text);
}

/** Remove C0, DEL and C1 control characters. */
export function stripControlCharacters(text: string): string {
	return text.replace(CONTROL_CHARACTERS_REGEX, "");
}

/**
 * Check if a character is whitespace.
 */
export function isWhitespaceChar(char: string): boolean {
	return /\s/.test(char);
}

// ---- row-frame.ts
/**
 * The box border a row may carry. Borders are drawn frame, not text: a copy leaves them out, and a soft-wrapped line
 * joins across them. This is the one place that says which glyphs and how much padding make a border.
 */

const FRAME_GLYPHS = "│┃";

/** What may precede a wrap mark on its row: indent and a box gutter, no text. */
export const LEADING_FRAME = new RegExp(`^[\\s${FRAME_GLYPHS}]*$`, "u");
/** The end of a row: blanks, then an optional border, then blanks. */
export const TRAILING_FRAME = new RegExp(`\\s*[${FRAME_GLYPHS}]?\\s*$`, "u");
/** A border at the end of a row, with the padding before it. */
export const TRAILING_GUTTER = new RegExp(`\\s*[${FRAME_GLYPHS}]$`, "u");
const LEADING_GUTTER = new RegExp(`^[${FRAME_GLYPHS}] ?`, "u");

/** A plain row without its left border and padding and/or its right padding and border, as the edges say. */
export function stripRowFrame(row: string, edges: { start: boolean; end: boolean }): string {
	const head = edges.start ? row.replace(LEADING_GUTTER, "") : row;
	return edges.end ? head.replace(TRAILING_GUTTER, "") : head;
}

// ---- row-marks.ts
/**
 * Row marks: zero-width APC sequences a producer puts in a rendered row to tell transcript search and selection copy
 * what the row is. Terminals ignore APC; the renderer strips every mark before output (`resolveFakeCursors`), as it
 * does cursor markers.
 */

/** APC string terminator (ST, ESC \). */
const ST = "\x1b\\";

/** Starts a row that continues the previous row's last word: the width cut the word between two characters. */
export const WRAP_JOIN_MARK = `\x1b_octo:wj${ST}`;

/**
 * Starts a row the width broke off the previous row at a space: copy joins the two rows with one space. Only content
 * a scroll view renders carries it (`withSoftWrapMarks`): that is the content fullscreen selection copies from, and
 * every other output (the footer, an export, a component's own render) stays free of it.
 */
export const WRAP_SPACE_MARK = `\x1b_octo:ws${ST}`;

let softWrapMarking = 0;

/** Render with rows broken at a space marked (`WRAP_SPACE_MARK`), as scroll-view content renders. */
export function withSoftWrapMarks<T>(render: () => T): T {
	softWrapMarking++;
	try {
		return render();
	} finally {
		softWrapMarking--;
	}
}

/** The space mark while scroll-view content renders, else nothing. */
export function softWrapSpaceMark(): string {
	return softWrapMarking > 0 ? WRAP_SPACE_MARK : "";
}

/** Marks a row that stands for hidden content (a collapsed block's "… N lines hidden" line). */
const FOLD_MARK = `\x1b_octo:fold${ST}`;

const ROW_MARK = /\x1b_octo:(?:wj|ws|fold)\x1b\\/g;

/** `text` marked as standing for hidden content, so search can say that the hidden text was not searched. */
export function markFolded(text: string): string {
	return `${FOLD_MARK}${text}`;
}

export function stripRowMarks(line: string): string {
	return line.replace(ROW_MARK, "");
}

/**
 * Whether `line`'s first word continues the previous row's last word. Only a join mark before the row's text counts:
 * a later one was carried into the middle of a row by a caller that re-wrapped joined rows.
 */
export function continuesPreviousRow(line: string): boolean {
	const at = line.indexOf(WRAP_JOIN_MARK);
	return at >= 0 && LEADING_FRAME.test(stripTerminalSequences(line.slice(0, at)));
}

/** How a soft-wrapped row continues the previous row, and where its mark sits (the frame before it is not text). */
export interface RowContinuation {
	/** `join`: the width cut a word, so the rows join without a space; `space`: the rows join with one space. */
	readonly kind: "join" | "space";
	/** The code-unit index of the mark in the row. */
	readonly at: number;
	/** The code-unit length of the mark. */
	readonly length: number;
}

/** The soft wrap `line` continues, when a wrap mark comes before the row's text; undefined for a row of its own. */
export function rowContinuation(line: string): RowContinuation | undefined {
	for (const [kind, mark] of [
		["join", WRAP_JOIN_MARK],
		["space", WRAP_SPACE_MARK],
	] as const) {
		const at = line.indexOf(mark);
		if (at >= 0 && LEADING_FRAME.test(stripTerminalSequences(line.slice(0, at)))) {
			return { kind, at, length: mark.length };
		}
	}
	return undefined;
}

export function isFoldRow(line: string): boolean {
	return line.includes(FOLD_MARK);
}

// ---- truncate.ts

function truncateFragmentToWidth(text: string, maxWidth: number): { text: string; width: number } {
	if (maxWidth <= 0 || text.length === 0) {
		return { text: "", width: 0 };
	}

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
			if (width + w > maxWidth) {
				break;
			}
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
			if (width + 3 > maxWidth) {
				break;
			}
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
			if (width + w > maxWidth) {
				return { text: result, width };
			}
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

/** Printable ASCII characters that end a segmenter run when they all follow it. */
const ASCII_STRETCH = 8;

/** Whether `ASCII_STRETCH` printable ASCII characters (or the rest of the text) start at `start`. */
function asciiStretch(text: string, start: number): boolean {
	const end = Math.min(text.length, start + ASCII_STRETCH);
	for (let i = start; i < end; i++) if (!isPrintableAsciiCode(text.charCodeAt(i))) return false;
	return true;
}

/** Whether the first `length` characters of `text` (all of it when shorter) are printable ASCII. */
function isPrintableAsciiPrefix(text: string, length: number): boolean {
	const end = Math.min(text.length, length);
	for (let i = 0; i < end; i++) if (!isPrintableAsciiCode(text.charCodeAt(i))) return false;
	return true;
}

/** End of the run starting at `start` that contains no tab or ANSI sequence. */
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
	const visibleWidth = prefixWidth + ellipsisWidth;
	let result: string;

	if (ellipsis.length > 0) {
		result = `${prefix}${hyperlinkClose}${reset}${ellipsis}${reset}`;
	} else {
		result = `${prefix}${hyperlinkClose}${reset}`;
	}

	return pad ? result + " ".repeat(Math.max(0, maxWidth - visibleWidth)) : result;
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
 * Properly handles ANSI escape codes (they don't count toward width).
 *
 * @param text - Text to truncate (may contain ANSI codes)
 * @param maxWidth - Maximum visible width
 * @param ellipsis - Ellipsis string to append when truncating (default: "…")
 * @param pad - If true, pad result with spaces to exactly maxWidth (default: false)
 * @returns Truncated text, optionally padded to exactly maxWidth
 */
export function truncateToWidth(text: string, maxWidth: number, ellipsis: string = "…", pad: boolean = false): string {
	if (maxWidth <= 0) {
		return "";
	}

	if (text.length === 0) {
		return pad ? " ".repeat(maxWidth) : "";
	}

	const ellipsisWidth = visibleWidth(ellipsis);
	if (ellipsisWidth >= maxWidth) {
		const textWidth = visibleWidth(text);
		if (textWidth <= maxWidth) {
			return pad ? text + " ".repeat(maxWidth - textWidth) : text;
		}

		const clippedEllipsis = truncateFragmentToWidth(ellipsis, maxWidth);
		if (clippedEllipsis.width === 0) {
			return pad ? " ".repeat(maxWidth) : "";
		}
		return finalizeTruncatedResult("", 0, clippedEllipsis.text, clippedEllipsis.width, maxWidth, pad);
	}

	// Printable ASCII is one cell per character: when the first `maxWidth + 1` characters are, the rest cannot change
	// the result, so a long plain line is not scanned to its end.
	if (isPrintableAsciiPrefix(text, maxWidth + 1)) {
		if (text.length <= maxWidth) {
			return pad ? text + " ".repeat(maxWidth - text.length) : text;
		}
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
	// Count a cell that may join the kept prefix; false once the text passed `maxWidth`.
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

	// One pass that stops where the text overflows: a styled row of tool output can be thousands of characters long and
	// only its first `maxWidth` cells matter. Printable ASCII is one cell per character and is taken in runs; anything
	// else goes through the grapheme segmenter.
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
		// Past `maxWidth - visibleSoFar + 1` more cells the text overflows, so a run is not scanned further.
		const limit = Math.min(text.length, i + maxWidth - visibleSoFar + 1);
		let end = i;
		while (end < limit && isPrintableAsciiCode(text.charCodeAt(end))) end++;
		// The last ASCII character before other text may begin a cluster with it (a letter and a combining mark).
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
		// Other text is segmented up to the next escape sequence, tab or stretch of plain ASCII: short ASCII gaps (accented
		// words) stay in one segmenter pass, which costs less than one per word, while a glyph before a long ASCII line
		// (a tool row's gutter) hands the line back to the fast path. A run ends only before printable ASCII, which always
		// starts a new cluster.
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
	const exhaustedInput = !overflowed && i >= text.length;

	if (!overflowed && exhaustedInput) {
		return pad ? text + " ".repeat(Math.max(0, maxWidth - visibleSoFar)) : text;
	}

	return finalizeTruncatedResult(result, keptWidth, ellipsis, ellipsisWidth, maxWidth, pad);
}

// ---- wrap.ts

/**
 * Split text into words while keeping ANSI codes attached.
 */
function splitIntoTokensWithAnsi(text: string): string[] {
	// Most transcript rows are printable ASCII. Preserve runs of spaces without
	// scanning each character for an ANSI sequence or creating grapheme slices.
	if (isPrintableAscii(text)) return text.match(/ +|[^ ]+/g) ?? [];
	const tokens: string[] = [];
	let current = "";
	let pendingAnsi = ""; // ANSI codes waiting to be attached to next visible content
	let currentKind: "space" | "word" | null = null;
	let i = 0;

	const flushCurrent = (): void => {
		if (!current) {
			return;
		}
		tokens.push(current);
		current = "";
		currentKind = null;
	};

	while (i < text.length) {
		const ansiResult = extractAnsiCode(text, i);
		if (ansiResult) {
			// Hold ANSI codes separately - they'll be attached to the next visible char
			pendingAnsi += ansiResult.code;
			i += ansiResult.length;
			continue;
		}

		// Visible text runs up to the next escape sequence.
		let end = text.indexOf("\x1b", i + 1);
		while (end !== -1 && ansiCodeLength(text, end) === 0) {
			end = text.indexOf("\x1b", end + 1);
		}
		if (end === -1) end = text.length;

		const chunk = text.slice(i, end);
		// Printable ASCII characters are single graphemes, so skip the segmenter for them.
		const ascii = isPrintableAscii(chunk);
		for (const segment of ascii ? chunk : graphemeSegments(chunk)) {
			const segmentIsSpace = segment === " ";
			if (!ascii && !segmentIsSpace && cjkBreakRegex.test(segment)) {
				flushCurrent();
				const token = pendingAnsi + segment;
				pendingAnsi = "";
				tokens.push(token);
				continue;
			}

			const segmentKind = segmentIsSpace ? "space" : "word";
			if (current && currentKind !== segmentKind) {
				flushCurrent();
			}

			// Attach any pending ANSI codes to this visible character
			if (pendingAnsi) {
				current += pendingAnsi;
				pendingAnsi = "";
			}

			currentKind = segmentKind;
			current += segment;
		}

		i = end;
	}

	// Handle any remaining pending ANSI codes (attach to last token)
	if (pendingAnsi) {
		if (current) {
			current += pendingAnsi;
		} else if (tokens.length > 0) {
			tokens[tokens.length - 1] += pendingAnsi;
		} else {
			current = pendingAnsi;
		}
	}

	if (current) {
		tokens.push(current);
	}

	return tokens;
}

/**
 * Wrap text with ANSI codes preserved.
 *
 * ONLY does word wrapping - NO padding, NO background colors.
 * Returns lines where each line is <= width visible chars.
 * Active ANSI codes are preserved across line breaks.
 *
 * @param text - Text to wrap (may contain ANSI codes and newlines)
 * @param width - Maximum visible width per line
 * @returns Array of wrapped lines (NOT padded to width)
 */
/**
 * Flatten cached lines. V8 keeps a string built by concatenation as a tree of its parts until something reads it
 * whole, and a cached line kept as such a tree retains several times its own size. Converting a string to a number
 * reads it whole, so V8 flattens it in place; the strings' values do not change.
 */
export function flattenLines(lines: readonly string[]): void {
	for (const line of lines) Number(line);
}

export function wrapTextWithAnsi(text: string, width: number): string[] {
	if (!text) {
		return [""];
	}

	// Handle newlines by processing each line separately
	// Track ANSI state across lines so styles carry over after literal newlines
	const inputLines = text.split(/\r\n|\r|\n/);
	const result: string[] = [];
	const tracker = new AnsiCodeTracker();

	for (const inputLine of inputLines) {
		// Prepend active ANSI codes from previous lines (except for first line)
		const prefix = result.length > 0 ? tracker.getActiveCodes() : "";
		const wrappedLines = wrapSingleLine(prefix + inputLine, width);
		for (const wrappedLine of wrappedLines) {
			result.push(wrappedLine);
		}
		// Update tracker with codes from this line for next iteration
		updateTrackerFromText(inputLine, tracker);
	}

	return result.length > 0 ? result : [""];
}

/** Whether `token` shows only spaces: the escape codes the splitter attached before them are not text. */
function isBlankToken(token: string): boolean {
	for (let i = 0; i < token.length;) {
		const code = ansiCodeLength(token, i);
		if (code > 0) i += code;
		else if (token[i] === " ") i++;
		else return false;
	}
	return true;
}

function wrapSingleLine(line: string, width: number): string[] {
	if (!line) {
		return [""];
	}

	const visibleLength = visibleWidth(line);
	if (visibleLength <= width) {
		return [line];
	}

	const wrapped: string[] = [];
	const tracker = new AnsiCodeTracker();
	const ascii = isPrintableAscii(line);
	const tokens = splitIntoTokensWithAnsi(line);

	let currentLine = "";
	let currentVisibleLength = 0;
	// A row break after a visible token (CJK text has no spaces) cuts no space: search joins such rows without one.
	let afterWhitespace = true;
	// Inside scroll-view content, a row that starts after a break at a space carries the space mark on its first
	// visible token, so a row of trailing whitespace alone stays unmarked (and dropped) as before.
	const spaceMark = softWrapSpaceMark();
	let markSpaceRow = false;

	for (const token of tokens) {
		const tokenVisibleLength = visibleWidth(token);
		// A styled space (`dim(" · ")` splits into a coloured space, then the dot) is still a space: a row never starts with it.
		const isWhitespace = ascii ? token.trim() === "" : isBlankToken(token);

		// Token itself is too long - break it character by character
		if (tokenVisibleLength > width && !isWhitespace) {
			if (currentVisibleLength > 0) {
				// Add specific reset for underline only (preserves background)
				const lineEndReset = tracker.getLineEndReset();
				if (lineEndReset) {
					currentLine += lineEndReset;
				}
				wrapped.push(currentLine);
				currentLine = "";
				currentVisibleLength = 0;
			}

			// Break long token - breakLongWord handles its own resets
			const broken = breakLongWord(token, width, tracker);
			if (wrapped.length > 0) broken[0] = (afterWhitespace ? spaceMark : WRAP_JOIN_MARK) + broken[0];
			markSpaceRow = false;
			for (let i = 0; i < broken.length - 1; i++) {
				wrapped.push(broken[i]);
			}
			currentLine = broken[broken.length - 1];
			currentVisibleLength = visibleWidth(currentLine);
			afterWhitespace = false;
			continue;
		}

		// Check if adding this token would exceed width
		const totalNeeded = currentVisibleLength + tokenVisibleLength;

		if (totalNeeded > width && currentVisibleLength > 0) {
			// Trim trailing whitespace, then add underline reset (not full reset, to preserve background)
			let lineToWrap = currentLine.trimEnd();
			const lineEndReset = tracker.getLineEndReset();
			if (lineEndReset) {
				lineToWrap += lineEndReset;
			}
			wrapped.push(lineToWrap);
			if (isWhitespace) {
				// Don't start new line with whitespace; the styles it carried still apply to what follows.
				if (!ascii) updateTrackerFromText(token, tracker);
				currentLine = tracker.getActiveCodes();
				currentVisibleLength = 0;
				afterWhitespace = true;
				markSpaceRow = spaceMark !== "";
				continue;
			} else {
				currentLine = (afterWhitespace ? spaceMark : WRAP_JOIN_MARK) + tracker.getActiveCodes() + token;
				currentVisibleLength = tokenVisibleLength;
				markSpaceRow = false;
			}
		} else {
			if (markSpaceRow && !isWhitespace) {
				currentLine = spaceMark + currentLine;
				markSpaceRow = false;
			}
			currentLine += token;
			currentVisibleLength += tokenVisibleLength;
		}

		afterWhitespace = isWhitespace;
		// Printable ASCII cannot change the active terminal style.
		if (!ascii) updateTrackerFromText(token, tracker);
	}

	if (currentLine) {
		// No reset at end of final line - let caller handle it
		wrapped.push(currentLine);
	}

	// Trailing whitespace can cause lines to exceed the requested width
	return wrapped.length > 0 ? wrapped.map((line) => line.trimEnd()) : [""];
}

/**
 * Split one grapheme wider than `width` (a base letter with many spacing marks) into code-point pieces that each fit.
 * A single code point wider than `width` stays whole: it cannot be split further.
 */
export function splitWideGrapheme(grapheme: string, width: number): string[] {
	const pieces: string[] = [];
	let piece = "";
	for (const codePoint of grapheme) {
		if (piece && visibleWidth(piece + codePoint) > width) {
			pieces.push(piece);
			piece = "";
		}
		piece += codePoint;
	}
	if (piece) pieces.push(piece);
	return pieces;
}

function breakLongWord(word: string, width: number, tracker: AnsiCodeTracker): string[] {
	if (isPrintableAscii(word)) {
		const active = tracker.getActiveCodes();
		if (!word) return [active];
		const lineEndReset = tracker.getLineEndReset();
		const lines: string[] = [];
		for (let i = 0; i < word.length; i += width) {
			const prefix = i === 0 ? active : WRAP_JOIN_MARK + active;
			const suffix = i + width < word.length ? lineEndReset : "";
			lines.push(prefix + word.slice(i, i + width) + suffix);
		}
		return lines;
	}

	const lines: string[] = [];
	let currentLine = tracker.getActiveCodes();
	let currentWidth = 0;

	const flushRow = (): void => {
		const lineEndReset = tracker.getLineEndReset();
		if (lineEndReset) currentLine += lineEndReset;
		lines.push(currentLine);
		currentLine = WRAP_JOIN_MARK + tracker.getActiveCodes();
		currentWidth = 0;
	};

	let i = 0;
	while (i < word.length) {
		const ansiResult = extractAnsiCode(word, i);
		if (ansiResult) {
			currentLine += ansiResult.code;
			tracker.process(ansiResult.code);
			i += ansiResult.length;
			continue;
		}

		let end = word.indexOf("\x1b", i + 1);
		while (end !== -1 && ansiCodeLength(word, end) === 0) {
			end = word.indexOf("\x1b", end + 1);
		}
		if (end === -1) end = word.length;

		const textPortion = word.slice(i, end);
		if (isPrintableAscii(textPortion)) {
			let pos = 0;
			while (pos < textPortion.length) {
				if (currentWidth >= width) flushRow();
				const take = Math.min(width - currentWidth, textPortion.length - pos);
				currentLine += textPortion.slice(pos, pos + take);
				currentWidth += take;
				pos += take;
			}
		} else {
			for (const seg of graphemeSegmenter.segment(textPortion)) {
				const pieces = visibleWidth(seg.segment) > width ? splitWideGrapheme(seg.segment, width) : [seg.segment];
				for (const grapheme of pieces) {
					if (!grapheme) continue;
					const graphemeWidth = visibleWidth(grapheme);
					// A grapheme wider than the whole row goes on a row of its own: flushing an empty row first would only add a blank one.
					if (currentWidth > 0 && currentWidth + graphemeWidth > width) flushRow();
					currentLine += grapheme;
					currentWidth += graphemeWidth;
				}
			}
		}
		i = end;
	}

	if (currentLine) {
		// No reset at end of final segment - caller handles continuation
		lines.push(currentLine);
	}

	return lines.length > 0 ? lines : [""];
}
