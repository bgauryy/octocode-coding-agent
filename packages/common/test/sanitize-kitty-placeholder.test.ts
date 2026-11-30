/**
 * The Kitty image placeholder (U+10EEEE): under tmux a terminal draws a row of them as an image. Text a model, a tool
 * or a server wrote never carries it to the screen, and text the model reads shows it as an escape.
 */
import { describe, expect, it } from "vitest";
import { sanitizeTerminalText, styledLine, visibleControls } from "../src/sanitize.ts";

const PLACEHOLDER = "\u{10eeee}";
const untrusted = `    ${PLACEHOLDER}\u{0305}${PLACEHOLDER} spoofed image row`;

describe("the Kitty placeholder in untrusted text", () => {
	it("never survives sanitizing", () => {
		expect(sanitizeTerminalText(untrusted).includes(PLACEHOLDER)).toBe(false);
		expect(styledLine(`\x1b[31m${untrusted}\x1b[0m`).includes(PLACEHOLDER)).toBe(false);
	});

	it("shows as an escape in text the model reads", () => {
		expect(visibleControls(untrusted).includes(PLACEHOLDER)).toBe(false);
		expect(visibleControls(untrusted)).toContain("\\u{10eeee}");
	});
});
