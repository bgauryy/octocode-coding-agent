export type {
	CellDimensions,
	ImageDimensions,
	ImageProtocol,
	TerminalCapabilities,
} from "@octocodeai/octocode-common/terminal-capabilities";

export interface ImageRenderOptions {
	maxWidthCells?: number;
	maxHeightCells?: number;
	preserveAspectRatio?: boolean;
	/** Kitty image ID. If provided, reuses/replaces existing image with this ID. */
	imageId?: number;
	/** Whether Kitty should apply its default cursor movement after placement. */
	moveCursor?: boolean;
}

export interface ImageCellSize {
	columns: number;
	rows: number;
}
