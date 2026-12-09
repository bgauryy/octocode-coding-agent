import { ansiCodeLength, extractAnsiCode } from "../ansi.ts";
import { AnsiCodeTracker, updateTrackerFromText } from "./ansi-tracker.ts";
import { cjkBreakRegex, softWrapSpaceMark, WRAP_JOIN_MARK } from "./chars-and-marks.ts";
import { graphemeSegmenter, isPrintableAscii } from "./grapheme.ts";
import { graphemeSegments, visibleWidth } from "./visible-width.ts";

function splitIntoTokensWithAnsi(text: string): string[] {
	if (isPrintableAscii(text)) return text.match(/ +|[^ ]+/g) ?? [];
	const tokens: string[] = [];
	let current = "";
	let pendingAnsi = "";
	let currentKind: "space" | "word" | null = null;
	let i = 0;

	const flushCurrent = (): void => {
		if (!current) return;
		tokens.push(current);
		current = "";
		currentKind = null;
	};

	while (i < text.length) {
		const ansiResult = extractAnsiCode(text, i);
		if (ansiResult) {
			pendingAnsi += ansiResult.code;
			i += ansiResult.length;
			continue;
		}

		let end = text.indexOf("\x1b", i + 1);
		while (end !== -1 && ansiCodeLength(text, end) === 0) {
			end = text.indexOf("\x1b", end + 1);
		}
		if (end === -1) end = text.length;

		const chunk = text.slice(i, end);
		const ascii = isPrintableAscii(chunk);
		for (const segment of ascii ? chunk : graphemeSegments(chunk)) {
			const segmentIsSpace = segment === " ";
			if (!ascii && !segmentIsSpace && cjkBreakRegex.test(segment)) {
				flushCurrent();
				tokens.push(pendingAnsi + segment);
				pendingAnsi = "";
				continue;
			}

			const segmentKind = segmentIsSpace ? "space" : "word";
			if (current && currentKind !== segmentKind) flushCurrent();
			if (pendingAnsi) {
				current += pendingAnsi;
				pendingAnsi = "";
			}
			currentKind = segmentKind;
			current += segment;
		}

		i = end;
	}

	if (pendingAnsi) {
		if (current) current += pendingAnsi;
		else if (tokens.length > 0) tokens[tokens.length - 1] += pendingAnsi;
		else current = pendingAnsi;
	}
	if (current) tokens.push(current);

	return tokens;
}

/**
 * Flatten cached lines. V8 keeps a string built by concatenation as a tree of its parts until something reads it
 * whole, and a cached line kept as such a tree retains several times its own size.
 */
export function flattenLines(lines: readonly string[]): void {
	for (const line of lines) Number(line);
}

export function wrapTextWithAnsi(text: string, width: number): string[] {
	if (!text) return [""];

	const inputLines = text.split(/\r\n|\r|\n/);
	const result: string[] = [];
	const tracker = new AnsiCodeTracker();

	for (const inputLine of inputLines) {
		const prefix = result.length > 0 ? tracker.getActiveCodes() : "";
		const wrappedLines = wrapSingleLine(prefix + inputLine, width);
		for (const wrappedLine of wrappedLines) result.push(wrappedLine);
		updateTrackerFromText(inputLine, tracker);
	}

	return result.length > 0 ? result : [""];
}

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
	if (!line) return [""];
	if (visibleWidth(line) <= width) return [line];

	const wrapped: string[] = [];
	const tracker = new AnsiCodeTracker();
	const ascii = isPrintableAscii(line);
	const tokens = splitIntoTokensWithAnsi(line);

	let currentLine = "";
	let currentVisibleLength = 0;
	let afterWhitespace = true;
	const spaceMark = softWrapSpaceMark();
	let markSpaceRow = false;

	for (const token of tokens) {
		const tokenVisibleLength = visibleWidth(token);
		const isWhitespace = ascii ? token.trim() === "" : isBlankToken(token);

		if (tokenVisibleLength > width && !isWhitespace) {
			if (currentVisibleLength > 0) {
				const lineEndReset = tracker.getLineEndReset();
				if (lineEndReset) currentLine += lineEndReset;
				wrapped.push(currentLine);
				currentLine = "";
				currentVisibleLength = 0;
			}

			const broken = breakLongWord(token, width, tracker);
			if (wrapped.length > 0) broken[0] = (afterWhitespace ? spaceMark : WRAP_JOIN_MARK) + broken[0];
			markSpaceRow = false;
			for (let i = 0; i < broken.length - 1; i++) wrapped.push(broken[i]);
			currentLine = broken[broken.length - 1];
			currentVisibleLength = visibleWidth(currentLine);
			afterWhitespace = false;
			continue;
		}

		if (currentVisibleLength + tokenVisibleLength > width && currentVisibleLength > 0) {
			let lineToWrap = currentLine.trimEnd();
			const lineEndReset = tracker.getLineEndReset();
			if (lineEndReset) lineToWrap += lineEndReset;
			wrapped.push(lineToWrap);
			if (isWhitespace) {
				if (!ascii) updateTrackerFromText(token, tracker);
				currentLine = tracker.getActiveCodes();
				currentVisibleLength = 0;
				afterWhitespace = true;
				markSpaceRow = spaceMark !== "";
				continue;
			}
			currentLine = (afterWhitespace ? spaceMark : WRAP_JOIN_MARK) + tracker.getActiveCodes() + token;
			currentVisibleLength = tokenVisibleLength;
			markSpaceRow = false;
		} else {
			if (markSpaceRow && !isWhitespace) {
				currentLine = spaceMark + currentLine;
				markSpaceRow = false;
			}
			currentLine += token;
			currentVisibleLength += tokenVisibleLength;
		}

		afterWhitespace = isWhitespace;
		if (!ascii) updateTrackerFromText(token, tracker);
	}

	if (currentLine) wrapped.push(currentLine);
	return wrapped.length > 0 ? wrapped.map((row) => row.trimEnd()) : [""];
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
		const step = Math.max(1, width);
		for (let i = 0; i < word.length; i += step) {
			const prefix = i === 0 ? active : WRAP_JOIN_MARK + active;
			const suffix = i + step < word.length ? lineEndReset : "";
			lines.push(prefix + word.slice(i, i + step) + suffix);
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
		while (end !== -1 && ansiCodeLength(word, end) === 0) end = word.indexOf("\x1b", end + 1);
		if (end === -1) end = word.length;

		const textPortion = word.slice(i, end);
		if (isPrintableAscii(textPortion)) {
			let pos = 0;
			while (pos < textPortion.length) {
				if (currentWidth > 0 && currentWidth >= width) flushRow();
				const take = Math.max(1, Math.min(width - currentWidth, textPortion.length - pos));
				currentLine += textPortion.slice(pos, pos + take);
				currentWidth += take;
				pos += take;
			}
		} else {
			for (const seg of graphemeSegmenter.segment(textPortion)) {
				const pieces = visibleWidth(seg.segment) > width ? splitWideGrapheme(seg.segment, width) : [seg.segment];
				for (const grapheme of pieces) {
					if (!grapheme) continue;
					const w = visibleWidth(grapheme);
					if (currentWidth > 0 && currentWidth + w > width) flushRow();
					currentLine += grapheme;
					currentWidth += w;
				}
			}
		}
		i = end;
	}

	if (currentLine) lines.push(currentLine);
	return lines.length > 0 ? lines : [""];
}
