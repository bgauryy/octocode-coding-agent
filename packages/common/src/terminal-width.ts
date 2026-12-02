/** Host-free terminal text width, truncation, padding and ANSI-aware wrapping. */

export { ansiCodeLength, extractAnsiCode, stripTerminalSequences } from "./ansi.ts";
export {
	AnsiCodeTracker,
	closeOpenStyles,
	getActiveBackgroundAnsi,
	getActiveOsc8Close,
	updateTrackerFromText,
} from "./terminal-width/ansi-tracker.ts";
export {
	autocompleteBoundaryRegex,
	autocompleteSeparatorRegex,
	cjkBreakRegex,
	continuesPreviousRow,
	hasControlCharacter,
	isFoldRow,
	isWhitespaceChar,
	LEADING_FRAME,
	markFolded,
	PUNCTUATION_REGEX,
	type RowContinuation,
	rowContinuation,
	softWrapSpaceMark,
	stripControlCharacters,
	stripRowFrame,
	stripRowMarks,
	TRAILING_FRAME,
	TRAILING_GUTTER,
	withSoftWrapMarks,
	WRAP_JOIN_MARK,
	WRAP_SPACE_MARK,
} from "./terminal-width/chars-and-marks.ts";
export {
	getGraphemeSegmenter,
	getWordSegmenter,
	graphemeSegmenter,
	graphemeWidth,
	isPrintableAscii,
} from "./terminal-width/grapheme.ts";
export { padToWidth, truncateToWidth } from "./terminal-width/truncate.ts";
export { clearWidthCache, graphemeSegments, visibleWidth } from "./terminal-width/visible-width.ts";
export { flattenLines, splitWideGrapheme, wrapTextWithAnsi } from "./terminal-width/wrap.ts";
