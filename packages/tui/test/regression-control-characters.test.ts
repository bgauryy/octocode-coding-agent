import assert from "node:assert";
import { afterEach, describe, it } from "node:test";
import { Input } from "../src/components/input.ts";
import { resetCapabilitiesCache, setCapabilities } from "../src/terminal-image/capabilities.ts";
import { imageFallback, renderImage } from "../src/terminal-image.ts";

const OSC_52 = "\x1b]52;c;aGk=\x07";

describe("file autocomplete with control characters in names", () => {});

describe("Input paste with control characters", () => {
	it("drops them like typed input does", () => {
		const input = new Input();
		input.handleInput(`\x1b[200~a${OSC_52}b\x9b2J\x1b[201~`);
		assert.strictEqual(input.getValue(), "a]52;c;aGk=b2J");
	});
});

describe("image escape payloads", () => {
	afterEach(() => resetCapabilitiesCache());

	for (const images of ["kitty", "iterm2"] as const) {
		it(`${images}: refuses image data that is not base64`, () => {
			setCapabilities({ images, trueColor: true, hyperlinks: false });
			const dimensions = { widthPx: 10, heightPx: 10 };
			assert.ok(renderImage("iVBORw0KGgo=", dimensions), "valid base64 still renders");
			assert.strictEqual(renderImage(`AAAA\x1b\\${OSC_52}`, dimensions), null);
		});
	}

	it("strips control characters from the fallback text", () => {
		setCapabilities({ images: null, trueColor: true, hyperlinks: false });
		const text = imageFallback(`image/png${OSC_52}`, undefined, `shot${OSC_52}.png`);
		assert.ok(!/[\x07\x1b]/.test(text), JSON.stringify(text));
	});
});
