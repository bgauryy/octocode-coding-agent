import {
	allocateImageId,
	deleteAllKittyImages,
	deleteAllKittyPlacements,
	deleteKittyImage,
	encodeITerm2,
	encodeKitty,
	hyperlink,
	imageFallback,
	TMUX_PASSTHROUGH_LIMIT,
} from "@octocodeai/octocode-common/terminal-capabilities";
import { getCapabilities, getCellDimensions, kittyPlaceholderMode } from "./terminal-image/capabilities.ts";
import { KITTY_PREFIX, registerKittyImageMetadata } from "./terminal-image/kitty-metadata.ts";
import {
	isKittyPlaceholderLine,
	kittyPlaceholderRows,
	kittyPlaceholdersFit,
} from "./terminal-image/kitty-placeholder.ts";
import type { CellDimensions, ImageCellSize, ImageDimensions, ImageRenderOptions } from "./terminal-image/types.ts";

export {
	allocateImageId,
	deleteAllKittyImages,
	deleteAllKittyPlacements,
	deleteKittyImage,
	encodeITerm2,
	encodeKitty,
	hyperlink,
	imageFallback,
	TMUX_PASSTHROUGH_LIMIT,
};

const ITERM2_PREFIX = "\x1b]1337;File=";
/** Any character outside base64 and line breaks. */
const NON_BASE64 = /[^A-Za-z0-9+/=\r\n]/;

export function isImageLine(line: string): boolean {
	// Fast path: sequence at line start (single-row images)
	if (line.startsWith(KITTY_PREFIX) || line.startsWith(ITERM2_PREFIX)) {
		return true;
	}
	// Slow path: sequence elsewhere (multi-row images have cursor-up prefix)
	if (line.includes(KITTY_PREFIX) || line.includes(ITERM2_PREFIX)) return true;
	// Placeholder rows are cells, not sequences; they only count where tmux placeholders are in use. The mode check is
	// a cached flag and the pattern scans the row's leading blanks and styles, so the flag goes first.
	return kittyPlaceholderMode() && isKittyPlaceholderLine(line);
}

function chooseLessDistortedCellCount(upperCount: number, idealCount: number): number {
	if (upperCount <= 1) return upperCount;

	const lowerCount = upperCount - 1;
	const upperDistortion = Math.max(upperCount / idealCount, idealCount / upperCount);
	const lowerDistortion = Math.max(lowerCount / idealCount, idealCount / lowerCount);
	return lowerDistortion < upperDistortion ? lowerCount : upperCount;
}

function calculateImageCellSize(
	imageDimensions: ImageDimensions,
	maxWidthCells: number,
	maxHeightCells?: number,
	cellDimensions: CellDimensions = { widthPx: 9, heightPx: 18 },
	optimizeAspectRatio = false,
): ImageCellSize {
	const maxWidth = Math.max(1, Math.floor(maxWidthCells));
	const maxHeight = maxHeightCells === undefined ? undefined : Math.max(1, Math.floor(maxHeightCells));
	const imageWidth = Math.max(1, imageDimensions.widthPx);
	const imageHeight = Math.max(1, imageDimensions.heightPx);

	const widthScale = (maxWidth * cellDimensions.widthPx) / imageWidth;
	const heightScale = maxHeight === undefined ? widthScale : (maxHeight * cellDimensions.heightPx) / imageHeight;
	const scale = Math.min(widthScale, heightScale);

	const scaledWidthPx = imageWidth * scale;
	const scaledHeightPx = imageHeight * scale;
	let columns = Math.max(1, Math.min(maxWidth, Math.ceil(scaledWidthPx / cellDimensions.widthPx)));
	const heightRows = scaledHeightPx / cellDimensions.heightPx;
	let rows = Math.max(1, Math.ceil(heightRows));
	if (maxHeight !== undefined) {
		rows = Math.min(maxHeight, rows);
	}

	if (!optimizeAspectRatio) {
		return { columns, rows };
	}

	if (widthScale <= heightScale) {
		const idealRows = (columns * cellDimensions.widthPx * imageHeight) / (imageWidth * cellDimensions.heightPx);
		rows = chooseLessDistortedCellCount(rows, idealRows);
	} else {
		const idealColumns = (rows * cellDimensions.heightPx * imageWidth) / (imageHeight * cellDimensions.widthPx);
		columns = chooseLessDistortedCellCount(columns, idealColumns);
	}

	return { columns, rows };
}

export function calculateImageRows(
	imageDimensions: ImageDimensions,
	targetWidthCells: number,
	cellDimensions: CellDimensions = { widthPx: 9, heightPx: 18 },
): number {
	return calculateImageCellSize(imageDimensions, targetWidthCells, undefined, cellDimensions).rows;
}

export function renderImage(
	base64Data: string,
	imageDimensions: ImageDimensions,
	options: ImageRenderOptions = {},
): { sequence: string; columns: number; rows: number; imageId?: number; lines?: string[] } | null {
	const caps = getCapabilities();

	if (!caps.images) {
		return null;
	}

	// The payload is written inside a Kitty APC or iTerm2 OSC string. Anything but base64 (an ESC or BEL from an
	// untrusted tool result) could end that string early and start a sequence of its own, so callers get the fallback.
	if (NON_BASE64.test(base64Data)) {
		return null;
	}

	const maxWidth = options.maxWidthCells ?? 80;
	// Reduce Kitty's cell-aligned distortion without shrinking iTerm2 reservations.
	const size = calculateImageCellSize(
		imageDimensions,
		maxWidth,
		options.maxHeightCells,
		getCellDimensions(),
		caps.images === "kitty",
	);

	if (caps.images === "kitty" && kittyPlaceholderMode()) {
		// tmux does not track placements, so show the image as placeholder cells that tmux stores and redraws.
		if (!kittyPlaceholdersFit(size.columns, size.rows)) return null;
		const imageId = options.imageId ?? allocateImageId();
		const sequence = encodeKitty(base64Data, { columns: size.columns, rows: size.rows, imageId, virtual: true });
		const lines = kittyPlaceholderRows(imageId, size.columns, size.rows);
		lines[0] = sequence + lines[0];
		return { sequence, columns: size.columns, rows: size.rows, imageId, lines };
	}

	if (caps.images === "kitty") {
		if (options.imageId !== undefined) {
			registerKittyImageMetadata({
				imageId: options.imageId,
				columns: size.columns,
				rows: size.rows,
				widthPx: imageDimensions.widthPx,
				heightPx: imageDimensions.heightPx,
			});
		}
		const sequence = encodeKitty(base64Data, {
			columns: size.columns,
			rows: size.rows,
			imageId: options.imageId,
			moveCursor: options.moveCursor,
		});
		return { sequence, columns: size.columns, rows: size.rows, imageId: options.imageId };
	}

	if (caps.images === "iterm2") {
		const sequence = encodeITerm2(base64Data, {
			width: size.columns,
			height: "auto",
			preserveAspectRatio: options.preserveAspectRatio ?? true,
		});
		return { sequence, columns: size.columns, rows: size.rows };
	}

	return null;
}
