import { ansiCodeLength, extractAnsiCode } from "./ansi-codes.ts";
import { AnsiCodeTracker, updateTrackerFromText } from "./ansi-tracker.ts";
import { cjkBreakRegex } from "./chars.ts";
import { softWrapSpaceMark, WRAP_JOIN_MARK } from "./row-marks.ts";
import { graphemeSegmenter, graphemeSegments, isPrintableAscii, visibleWidth } from "./width.ts";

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
