import { eastAsianWidth } from "get-east-asian-width";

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

function couldBeEmoji(segment: string): boolean {
	const cp = segment.codePointAt(0)!;
	return (
		(cp >= 0x1f000 && cp <= 0x1fbff) ||
		(cp >= 0x2300 && cp <= 0x23ff) ||
		(cp >= 0x2600 && cp <= 0x27bf) ||
		(cp >= 0x2b50 && cp <= 0x2b55) ||
		segment.includes("\uFE0F") ||
		segment.length > 2
	);
}

const zeroWidthRegex = /^(?:\p{Default_Ignorable_Code_Point}|\p{Control}|\p{Mark}|\p{Surrogate})+$/v;
const leadingNonPrintingRegex = /^[\p{Default_Ignorable_Code_Point}\p{Control}\p{Format}\p{Mark}\p{Surrogate}]+/v;
const nonPrintingCharRegex = /^(?:\p{Default_Ignorable_Code_Point}|\p{Control}|\p{Format}|\p{Mark}|\p{Surrogate})$/v;
const markCharRegex = /^\p{Mark}$/v;
const terminalSpacingMarkRegex =
	/^(?:[\p{Spacing_Mark}--[\u1734\u302E\u302F]]|[\u065F\u0F7F\u102B\u102C\u1031\u1033-\u1035\u1038\u103A-\u103E])+$/v;
let rgiEmojiRegex: RegExp | undefined;
const isRgiEmoji = (segment: string): boolean => (rgiEmojiRegex ??= /^\p{RGI_Emoji}$/v).test(segment);

export function isPrintableAscii(str: string): boolean {
	for (let i = 0; i < str.length; i++) {
		const code = str.charCodeAt(i);
		if (code < 0x20 || code > 0x7e) return false;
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

	if (terminalSpacingMarkRegex.test(segment)) {
		// oxlint-disable-next-line typescript/no-misused-spread -- counts code points inside one grapheme on purpose
		return [...segment].length;
	}

	if (zeroWidthRegex.test(segment)) return 0;
	if (couldBeEmoji(segment) && isRgiEmoji(segment)) return 2;

	const base = segment.replace(leadingNonPrintingRegex, "");
	const cp = base.codePointAt(0);
	if (cp === undefined) return 0;

	if (cp >= 0x1f1e6 && cp <= 0x1f1ff) return 2;

	let width = eastAsianWidth(cp);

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
				width += eastAsianWidth(c);
			} else if (c === 0x0e33 || c === 0x0eb3) {
				width += 1;
			}
			followsMark = false;
		}
	}

	return width;
}
