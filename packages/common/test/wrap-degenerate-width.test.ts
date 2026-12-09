import { describe, expect, it } from "vitest";
import { stripRowMarks } from "../src/terminal-width/chars-and-marks.ts";
import { visibleWidth } from "../src/terminal-width/visible-width.ts";
import { wrapTextWithAnsi } from "../src/terminal-width/wrap.ts";

describe("wrapTextWithAnsi with a width below one", () => {
	it.each([0, -3])("puts one character on each row at width %i and terminates", (width) => {
		const rows = wrapTextWithAnsi("abcdefgh", width).map(stripRowMarks);
		expect(rows).toEqual(["a", "b", "c", "d", "e", "f", "g", "h"]);
	});

	it("terminates on a styled word with a hyperlink at width 0", () => {
		const text = "\x1b]8;;http://x\x07abc\x1b]8;;\x07 \x1b[31mdef\x1b[0m";
		const rows = wrapTextWithAnsi(text, 0);
		for (const row of rows) expect(visibleWidth(row)).toBeLessThanOrEqual(1);
	});
});
