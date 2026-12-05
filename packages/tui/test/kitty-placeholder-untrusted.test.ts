/**
 * Under tmux with Kitty images, rows of placeholder cells (U+10EEEE) are images: they keep their own sizing and skip
 * width clipping. Text a model, a tool or a server wrote can hold that character too (sanitizing strips it; see the
 * common package's test): a row that only looks like an image row is clipped like any other.
 */
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { isImageLine, renderImage } from "../src/terminal-image.ts";
import { resetCapabilitiesCache, setCapabilities, setCellDimensions } from "../src/terminal-image/capabilities.ts";
import { clipLineToWidth } from "../src/tui/clip.ts";
import { visibleWidth } from "@octocodeai/octocode-common/terminal-width";

const PLACEHOLDER = "\u{10eeee}";
const TMUX_KITTY = { images: "kitty", trueColor: true, hyperlinks: true, kittyPlaceholders: true } as const;

beforeEach(() => {
	setCapabilities(TMUX_KITTY);
	setCellDimensions({ widthPx: 10, heightPx: 20 });
});
afterEach(() => resetCapabilitiesCache());

describe("the Kitty placeholder in untrusted text", () => {
	it("a row of spaces then the placeholder is clipped to the terminal width", () => {
		const row = `    ${PLACEHOLDER}${"x".repeat(200)}`;
		assert.ok(visibleWidth(clipLineToWidth(row, 40)) <= 40);
		const styled = `\x1b[1m  ${PLACEHOLDER}${"y".repeat(200)}\x1b[0m`;
		assert.ok(visibleWidth(clipLineToWidth(styled, 40)) <= 40);
	});

	it("an image's own placeholder rows still count as image rows", () => {
		const image = renderImage("A".repeat(4000), { widthPx: 40, heightPx: 40 }, { maxWidthCells: 4, imageId: 7 });
		assert.ok(image?.lines && image.lines.length > 1);
		for (const line of image.lines) assert.equal(isImageLine(line), true);
		// Indented by a component's padding, a later row is still an image row.
		assert.equal(isImageLine(`  ${image.lines[1]}`), true);
	});
});
