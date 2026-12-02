export type { ImageProtocol, ImageTranscoder, TerminalCapabilities, TerminalColorMode } from "./terminal-types.ts";
export {
	type CellDimensions,
	detectCapabilities,
	getCapabilities,
	getCellDimensions,
	getTerminalColorMode,
	kittyPlaceholderMode,
	resetCapabilitiesCache,
	setCapabilities,
	setCapabilityOverrides,
	setCellDimensions,
	setProbedImageProtocol,
	shouldProbeKittyGraphics,
} from "./terminal-capabilities/capabilities.ts";
export {
	getGifDimensions,
	getImageDimensions,
	getJpegDimensions,
	getPngDimensions,
	getWebpDimensions,
	type ImageDimensions,
} from "./terminal-capabilities/dimensions.ts";
export {
	allocateImageId,
	deleteAllKittyImages,
	deleteAllKittyPlacements,
	deleteKittyImage,
	encodeITerm2,
	encodeKitty,
	getImageTranscoder,
	hyperlink,
	imageFallback,
	onImageTranscoderChange,
	setImageTranscoder,
	TMUX_PASSTHROUGH_LIMIT,
} from "./terminal-capabilities/image.ts";
