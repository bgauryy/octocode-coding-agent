import { getCapabilities, setImageTranscoder } from "@octocodeai/octocode-common/terminal-capabilities";
import type { ImageTranscoder } from "@octocodeai/octocode-common/terminal-types";
import { requireRustCoreNapi } from "../rust-core/napi-bridge.ts";

/** An image of any supported format as PNG with its EXIF orientation applied; null when the bytes are no image. */
export async function convertImageBytesToPng(bytes: Uint8Array): Promise<Uint8Array | null> {
	return requireRustCoreNapi().imageToPng(bytes);
}

/**
 * Convert image to PNG format for terminal display.
 * Kitty graphics protocol requires PNG format (f=100).
 */
export async function convertToPng(
	base64Data: string,
	mimeType: string,
): Promise<{ data: string; mimeType: string } | null> {
	if (mimeType === "image/png") {
		return { data: base64Data, mimeType };
	}

	const bytes = new Uint8Array(Buffer.from(base64Data, "base64"));
	const pngBytes = await convertImageBytesToPng(bytes);
	if (!pngBytes) {
		return null;
	}

	return {
		data: Buffer.from(pngBytes).toString("base64"),
		mimeType: "image/png",
	};
}

/** A synchronous PNG transcoder for octocode-tui's Kitty image rendering. */
export function loadPngTranscoder(): ImageTranscoder {
	const addon = requireRustCoreNapi();
	return (base64Data) => {
		const pngBytes = addon.imageToPngSync(new Uint8Array(Buffer.from(base64Data, "base64")));
		return pngBytes ? Buffer.from(pngBytes).toString("base64") : null;
	};
}

let pngTranscoderRegistered = false;

/**
 * On Kitty-protocol terminals, register the native PNG converter as octocode-tui's image transcoder so non-PNG
 * images render. `onRegistered` runs once after registration so callers can re-render images that showed text
 * fallbacks; it is not called if the transcoder was already registered.
 */
export function ensurePngTranscoder(onRegistered: () => void): void {
	if (pngTranscoderRegistered || getCapabilities().images !== "kitty") return;
	setImageTranscoder(loadPngTranscoder());
	pngTranscoderRegistered = true;
	onRegistered();
}
