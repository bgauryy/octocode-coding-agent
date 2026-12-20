import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { encodeKitty, renderImage, TMUX_PASSTHROUGH_LIMIT } from "../src/terminal-image.ts";
import { resetCapabilitiesCache, setCapabilities, setCellDimensions } from "../src/terminal-image/capabilities.ts";
import { kittyPassthroughUploads, TmuxImageReupload } from "../src/terminal-image/tmux-reupload.ts";

const TMUX_KITTY = { images: "kitty", trueColor: true, hyperlinks: true, kittyPlaceholders: true } as const;
const PNG = "A".repeat(10000);

beforeEach(() => setCellDimensions({ widthPx: 10, heightPx: 20 }));
afterEach(() => resetCapabilitiesCache());

describe("kittyPassthroughUploads", () => {
	it("returns every Kitty envelope of the rendered lines, including a split upload, and nothing else", () => {
		setCapabilities(TMUX_KITTY);
		const small = renderImage(PNG, { widthPx: 40, heightPx: 40 }, { maxWidthCells: 4, imageId: 5 })!;
		const large = encodeKitty("B".repeat(TMUX_PASSTHROUGH_LIMIT + 5000), { imageId: 6, virtual: true });
		assert.equal(large.split("\x1bPtmux;").length - 1, 2);
		const other = "\x1bPtmux;\x1b\x1b]777;notify;a;b\x07\x1b\\";
		const lines = ["plain", ...small.lines!, `  ${large}row`, other];
		assert.equal(kittyPassthroughUploads(lines), small.sequence + large);
		assert.equal(kittyPassthroughUploads(["plain", other]), "");
	});

	it("skips an unterminated envelope", () => {
		assert.equal(kittyPassthroughUploads(["\x1bPtmux;\x1b\x1b_Ga=T;AAAA"]), "");
	});
});

describe("TmuxImageReupload", () => {
	it("sends the uploads when tmux lists a new client or cannot answer, not on a pane switch", async () => {
		let clients: readonly string[] | undefined = ["100 1"];
		let queries = 0;
		const reupload = new TmuxImageReupload(async () => {
			queries++;
			return clients;
		});
		const writes: string[] = [];
		const lines = () => ["\x1bPtmux;\x1b\x1b_Ga=T,i=1;AAAA\x1b\x1b\\\x1b\\\u{10eeee}"];
		const focus = () => reupload.focusIn(lines, (data) => writes.push(data));

		await focus(); // first check: clients not known yet
		assert.equal(writes.length, 1);
		assert.equal(writes[0], "\x1bPtmux;\x1b\x1b_Ga=T,i=1;AAAA\x1b\x1b\\\x1b\\");
		await focus(); // pane switch: same client
		assert.equal(writes.length, 1);
		clients = ["100 1", "200 2"]; // second client attached
		await focus();
		assert.equal(writes.length, 2);
		clients = ["200 2"]; // first client detached
		await focus();
		assert.equal(writes.length, 2);
		clients = undefined; // tmux did not answer
		await focus();
		assert.equal(writes.length, 3);
		assert.equal(queries, 5);
	});

	it("runs one check for focus-ins that arrive while one is pending, and writes nothing without uploads", async () => {
		let queries = 0;
		const reupload = new TmuxImageReupload(async () => {
			queries++;
			await new Promise((resolve) => setTimeout(resolve, 20));
			return ["1 1"];
		});
		const writes: string[] = [];
		await Promise.all([
			reupload.focusIn(
				() => ["text"],
				(data) => writes.push(data),
			),
			reupload.focusIn(
				() => ["text"],
				(data) => writes.push(data),
			),
		]);
		assert.equal(queries, 1);
		assert.deepEqual(writes, []);
	});
});
