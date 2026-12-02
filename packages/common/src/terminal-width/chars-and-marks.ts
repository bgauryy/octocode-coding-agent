import { stripTerminalSequences } from "../ansi.ts";

export const cjkBreakRegex =
	/[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}\p{Script_Extensions=Bopomofo}]/u;

const cjkPunctuationRegex = new RegExp(
	`(?:(?=\\p{Punctuation})${cjkBreakRegex.source}|[，．：；！？（）［］｛｝“”‘’…—])`,
	"u",
);
export const autocompleteSeparatorRegex = new RegExp(`(?:\\s|${cjkPunctuationRegex.source})`, "u");
export const autocompleteBoundaryRegex = new RegExp(`(?:^|${autocompleteSeparatorRegex.source})`, "u");

export const PUNCTUATION_REGEX = /[(){}[\]<>.,;:'"!?+\-=*/\\|&%^$#@~`]/;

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

/** Check if a character is whitespace. */
export function isWhitespaceChar(char: string): boolean {
	return /\s/.test(char);
}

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

const FOLD_MARK = `\x1b_octo:fold${ST}`;
const ROW_MARK = /\x1b_octo:(?:wj|ws|fold)\x1b\\/g;

/** `text` marked as standing for hidden content, so search can say that the hidden text was not searched. */
export function markFolded(text: string): string {
	return `${FOLD_MARK}${text}`;
}

export function stripRowMarks(line: string): string {
	return line.replace(ROW_MARK, "");
}

/** Whether `line`'s first word continues the previous row's last word. */
export function continuesPreviousRow(line: string): boolean {
	const at = line.indexOf(WRAP_JOIN_MARK);
	return at >= 0 && LEADING_FRAME.test(stripTerminalSequences(line.slice(0, at)));
}

/** How a soft-wrapped row continues the previous row, and where its mark sits (the frame before it is not text). */
export interface RowContinuation {
	readonly kind: "join" | "space";
	readonly at: number;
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
