import assert from "node:assert";
import { describe, it } from "node:test";
import { isKeyRelease, isKeyRepeat } from "../src/keys/sequences.ts";

describe("key release and repeat detection", () => {
	it("recognises kitty release and repeat sequences", () => {
		assert.ok(isKeyRelease("\x1b[99;5:3u"));
		assert.ok(isKeyRelease("\x1b[1;1:3A"));
		assert.ok(isKeyRelease("\x1b[3;1:3~"));
		assert.ok(isKeyRepeat("\x1b[99;5:2u"));
		assert.ok(isKeyRepeat("\x1b[1;1:2B"));
		assert.ok(!isKeyRelease("\x1b[99;5u"));
		assert.ok(!isKeyRepeat("\x1b[99;5:3u"));
	});

	it("never mistakes typed text for a release or repeat", () => {
		for (const text of ["ab:3Fcd", "ratio 1:3u", "x:2Ay", "mac 90:62:3F:A5"]) {
			assert.ok(!isKeyRelease(text), text);
			assert.ok(!isKeyRepeat(text), text);
		}
	});
});
