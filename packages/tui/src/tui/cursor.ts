/**
 * Cursor markers: the zero-width APC sequences components emit so the renderer can place the
 * hardware cursor (for IME candidate windows) and draw fake cursors.
 */

/** APC string terminator (ST, ESC \). APC ends with ST; BEL ends only OSC, and a terminal may swallow the rest of the row after it. */
const ST = "\x1b\\";

/**
 * Cursor position marker - APC (Application Program Command) sequence.
 * This is a zero-width escape sequence that terminals ignore.
 * Components emit this at the cursor position when focused.
 * TUI finds and strips this marker, then positions the hardware cursor there.
 */
export const CURSOR_MARKER = `\x1b_octo:c${ST}`;

/** Fake cursor markers - zero-width APC sequences around the text drawn as the cursor. */
export const FAKE_CURSOR_START = `\x1b_octo:fc${ST}`;
const FAKE_CURSOR_END = `\x1b_octo:/fc${ST}`;

export function renderFakeCursor(text: string): string {
	return `${FAKE_CURSOR_START}${text}${FAKE_CURSOR_END}`;
}
