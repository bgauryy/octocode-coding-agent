import { describe, expect, it, vi } from "vitest";
import type * as NapiBridge from "../src/core/rust-core/napi-bridge.ts";
import { encodePng, noisyPng, pixelSize } from "./octocode/helpers.ts";

const napi = vi.hoisted(() => ({ missing: false }));

vi.mock("../src/core/rust-core/napi-bridge.ts", async (importOriginal) => {
	const original = await importOriginal<typeof NapiBridge>();
	return {
		...original,
		requireRustCoreNapi: () => {
			if (napi.missing) throw new original.RustRuntimeMissingError();
			return original.requireRustCoreNapi();
		},
	};
});

import { RustRuntimeMissingError } from "../src/core/rust-core/napi-bridge.ts";
import { convertImageBytesToPng } from "../src/core/image/image-convert.ts";
import { resizeImage } from "../src/core/image/image-resize.ts";

describe("native image resizing", () => {
	it("resizes on the native addon to the limits it is given", async () => {
		const result = await resizeImage(noisyPng(64), "image/png", { maxWidth: 16, maxHeight: 16 });
		expect(result).toMatchObject({ wasResized: true, originalWidth: 64, originalHeight: 64, width: 16, height: 16 });
		expect(pixelSize(result!.data)).toEqual({ width: 16, height: 16 });
	});

	it("omits bytes that are no image and images too large to fit", async () => {
		expect(await resizeImage(Buffer.from("not an image"), "image/png")).toBeNull();
		expect(await resizeImage(noisyPng(16), "image/png", { maxBytes: 1 })).toBeNull();
	});

	it("keeps an oversized-width image's aspect ratio", async () => {
		const pixels = new Uint8Array(40 * 10 * 4).fill(200);
		const result = await resizeImage(encodePng(pixels, 40, 10), "image/png", { maxWidth: 20 });
		expect([result?.width, result?.height]).toEqual([20, 5]);
	});

	it("fails loudly, with no fallback, when the addon is not built", async () => {
		napi.missing = true;
		try {
			await expect(resizeImage(noisyPng(4), "image/png")).rejects.toBeInstanceOf(RustRuntimeMissingError);
			await expect(convertImageBytesToPng(noisyPng(4))).rejects.toBeInstanceOf(RustRuntimeMissingError);
		} finally {
			napi.missing = false;
		}
	});
});
