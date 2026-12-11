import { requireRustCoreNapi } from "../rust-core/napi-bridge.ts";

export interface ImageResizeOptions {
	maxWidth?: number; // Default: 2000
	maxHeight?: number; // Default: 2000
	maxBytes?: number; // Default: 4.5MB of base64 payload (below Anthropic's 5MB limit)
	jpegQuality?: number; // Default: 80
}

export interface ResizedImage {
	data: string; // base64
	mimeType: string;
	originalWidth: number;
	originalHeight: number;
	width: number;
	height: number;
	wasResized: boolean;
}

// 4.5MB of base64 payload. Provides headroom below Anthropic's 5MB limit.
const DEFAULT_MAX_BYTES = 4.5 * 1024 * 1024;

const DEFAULT_OPTIONS: Required<ImageResizeOptions> = {
	maxWidth: 2000,
	maxHeight: 2000,
	maxBytes: DEFAULT_MAX_BYTES,
	jpegQuality: 80,
};

/**
 * Resize an image to fit within the specified max dimensions and encoded file size, applying its EXIF orientation.
 * Decoding, resizing and encoding run on a native thread (`image_ops.rs` of the Rust addon), so they never block the
 * calling thread. Returns null when the bytes are no supported image or cannot be brought below maxBytes; throws
 * `RustRuntimeMissingError` when the addon is not built.
 *
 * Strategy for staying under maxBytes:
 * 1. First resize to maxWidth/maxHeight
 * 2. Try PNG, then JPEG at decreasing quality; the first that fits wins
 * 3. If still too large, progressively reduce dimensions until 1x1
 */
export async function resizeImage(
	inputBytes: Uint8Array,
	mimeType: string,
	options?: ImageResizeOptions,
): Promise<ResizedImage | null> {
	const limits = { ...DEFAULT_OPTIONS, ...options };
	const fitted = await requireRustCoreNapi().imageFit(inputBytes, limits);
	if (!fitted) return null;
	const resized = fitted.data && fitted.mimeType ? { data: fitted.data, mimeType: fitted.mimeType } : undefined;
	return {
		data: Buffer.from(resized?.data ?? inputBytes).toString("base64"),
		mimeType: resized?.mimeType ?? (mimeType || "image/png"),
		originalWidth: fitted.originalWidth,
		originalHeight: fitted.originalHeight,
		width: fitted.width,
		height: fitted.height,
		wasResized: resized !== undefined,
	};
}

/**
 * Format a dimension note for resized images.
 * This helps the model understand the coordinate mapping.
 */
export function formatDimensionNote(result: ResizedImage): string | undefined {
	if (!result.wasResized) {
		return undefined;
	}

	const scale = result.originalWidth / result.width;
	return `[Image: original ${result.originalWidth}x${result.originalHeight}, displayed at ${result.width}x${result.height}. Multiply coordinates by ${scale.toFixed(2)} to map to original image.]`;
}
