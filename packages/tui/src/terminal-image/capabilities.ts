/**
 * Terminal capabilities have one owner, `@octocodeai/octocode-common/terminal-capabilities`: the theme, the image
 * converter and this terminal read and write the same cache, overrides, cell size and probed image protocol.
 */
export {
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
} from "@octocodeai/octocode-common/terminal-capabilities";
