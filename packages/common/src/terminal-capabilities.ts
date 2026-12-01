import {
	detectMultiplexer,
	hasTmuxSession,
	tmuxClientTermFeatures,
	tmuxClientTerminalNames,
	tmuxPaneAllowsPassthrough,
} from "./multiplexer.ts";
import { isColorForced } from "./force-color.ts";
import type { ImageProtocol, ImageTranscoder, TerminalCapabilities, TerminalColorMode } from "./terminal-types.ts";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";

export type { ImageProtocol, ImageTranscoder, TerminalCapabilities, TerminalColorMode };

export interface ImageDimensions {
	widthPx: number;
	heightPx: number;
}

function isColorDisabled(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
	if (isColorForced(env)) return false;
	return Boolean(env.NO_COLOR) || Boolean(env.OCTOCODE_NO_COLOR) || env.TERM?.toLowerCase() === "dumb";
}

let cachedCapabilities: TerminalCapabilities | null = null;
let capabilityOverrides: Partial<TerminalCapabilities> = {};
let probedImageProtocol: ImageProtocol | undefined;

/**
 * Whether the attached tmux client forwards OSC 8 hyperlinks to the outer terminal. tmux only re-emits them when its
 * `client_termfeatures` lists `hyperlinks`, and strips them otherwise. A failed query counts as `false`.
 */
function probeTmuxHyperlinks(): boolean {
	return tmuxClientTermFeatures().includes("hyperlinks");
}

/** Outer terminals known to draw Kitty Unicode placeholders. WezTerm and Warp lack them, so they stay off. */
const PLACEHOLDER_TERMINALS = new Set(["kitty", "ghostty"]);

/**
 * Kitty images under tmux need three things: a client that draws Unicode placeholders, a pane that lets the DCS
 * passthrough envelope through, and 24-bit colour, because the image id travels in the foreground colour.
 */
function detectTmuxKittyImages(hasTrueColorHint: boolean): ImageProtocol {
	if (!hasTmuxSession()) return null;
	if (!tmuxClientTerminalNames().some((name) => PLACEHOLDER_TERMINALS.has(name.replace(/^xterm-/, "")))) return null;
	if (!tmuxPaneAllowsPassthrough()) return null;
	return hasTrueColorHint || tmuxClientTermFeatures().includes("RGB") ? "kitty" : null;
}

function detectCapabilitiesFromEnvironment(tmuxForwardsHyperlink: () => boolean): TerminalCapabilities {
	const termProgram = process.env.TERM_PROGRAM?.toLowerCase() || "";
	const terminalEmulator = process.env.TERMINAL_EMULATOR?.toLowerCase() || "";
	const term = process.env.TERM?.toLowerCase() || "";
	const colorTerm = process.env.COLORTERM?.toLowerCase() || "";
	const hasTrueColorHint = colorTerm === "truecolor" || colorTerm === "24bit" || term.endsWith("-direct");
	const isWindowsConsole = process.platform === "win32";

	// Emit OSC 8 hyperlinks only when tmux confirms it forwards.
	// Kitty images under tmux go through passthrough with Unicode placeholders; other protocols stay off.
	const multiplexer = detectMultiplexer();
	if (multiplexer === "tmux") {
		return {
			images: detectTmuxKittyImages(hasTrueColorHint),
			trueColor: hasTrueColorHint,
			hyperlinks: tmuxForwardsHyperlink(),
		};
	}

	// screen does not forward OSC 8 hyperlinks, so keep them off there.
	if (multiplexer === "screen") {
		return { images: null, trueColor: hasTrueColorHint, hyperlinks: false };
	}

	// Herdr forwards OSC 8 hyperlinks and supports the Kitty graphics protocol. Check it before
	// outer-terminal detection because variables like KITTY_WINDOW_ID can leak into its panes.
	if (termProgram === "herdr") {
		return { images: "kitty", trueColor: hasTrueColorHint, hyperlinks: true };
	}

	// Rex supports OSC 8 hyperlinks but only partially implements the Kitty graphics protocol
	// (no Unicode placeholders), so leave images off. Check it before outer-terminal detection.
	if (termProgram === "rex") {
		return { images: null, trueColor: true, hyperlinks: true };
	}

	if (process.env.KITTY_WINDOW_ID || termProgram === "kitty" || term === "xterm-kitty") {
		return { images: "kitty", trueColor: true, hyperlinks: true };
	}

	if (termProgram === "ghostty" || term.includes("ghostty") || process.env.GHOSTTY_RESOURCES_DIR) {
		return { images: "kitty", trueColor: true, hyperlinks: true };
	}

	if (process.env.WEZTERM_PANE || termProgram === "wezterm") {
		return { images: "kitty", trueColor: true, hyperlinks: true };
	}

	// Warp supports the Kitty graphics protocol and OSC 8 hyperlinks.
	if (termProgram === "warpterminal" || process.env.WARP_SESSION_ID || process.env.WARP_TERMINAL_SESSION_UUID) {
		return { images: "kitty", trueColor: true, hyperlinks: true };
	}

	if (process.env.ITERM_SESSION_ID || termProgram === "iterm.app") {
		return { images: "iterm2", trueColor: true, hyperlinks: true };
	}

	if (process.env.WT_SESSION) {
		return { images: null, trueColor: true, hyperlinks: true };
	}

	if (termProgram === "alacritty" || termProgram === "vscode" || termProgram === "zed") {
		return { images: null, trueColor: true, hyperlinks: true };
	}

	if (terminalEmulator === "jetbrains-jediterm") {
		return { images: null, trueColor: true, hyperlinks: false };
	}

	// Windows Terminal does not always set WT_SESSION, for example when it hosts
	// a cmd.exe launched directly from Win+R. Modern Windows consoles support
	// truecolor; keep hyperlinks off unless we positively detected support above.
	if (isWindowsConsole) {
		return { images: null, trueColor: true, hyperlinks: false };
	}

	// Unknown terminal: be conservative. OSC 8 is rendered invisibly as "just
	// text" on terminals that swallow it, which means the URL disappears from
	// the rendered output. Default to the legacy `text (url)` behavior unless we
	// have positively identified a hyperlink-capable terminal above.
	return { images: null, trueColor: hasTrueColorHint, hyperlinks: false };
}

function parseBooleanCapabilityOverride(value: string | undefined): boolean | undefined {
	return value === "1" ? true : value === "0" ? false : undefined;
}

function imageProtocolOverride(): ImageProtocol | undefined {
	const protocol = process.env.OCTOCODE_IMAGE_PROTOCOL?.toLowerCase();
	return protocol === "kitty" || protocol === "iterm2"
		? protocol
		: protocol === "none" || protocol === "0"
			? null
			: undefined;
}

/** Probe only automatic graphics detection; multiplexers and partial implementations stay conservative. */
export function shouldProbeKittyGraphics(): boolean {
	if (capabilityOverrides.images !== undefined || imageProtocolOverride() !== undefined) return false;
	const multiplexer = detectMultiplexer();
	if (multiplexer === "tmux" || multiplexer === "screen") return false;
	if (process.env.TERM_PROGRAM?.toLowerCase() === "rex") return false;
	return detectCapabilitiesFromEnvironment(() => false).images !== "iterm2";
}

/** Apply a terminal reply without overriding explicit configuration or changing unrelated capabilities. */
export function setProbedImageProtocol(protocol: ImageProtocol): boolean {
	if (!shouldProbeKittyGraphics()) return false;
	const previous = getCapabilities().images;
	probedImageProtocol = protocol;
	cachedCapabilities = null;
	return previous !== getCapabilities().images;
}

export function detectCapabilities(tmuxForwardsHyperlink: () => boolean = probeTmuxHyperlinks): TerminalCapabilities {
	const hyperlinks = parseBooleanCapabilityOverride(process.env.OCTOCODE_HYPERLINKS);
	const detected = detectCapabilitiesFromEnvironment(
		hyperlinks === undefined ? tmuxForwardsHyperlink : () => hyperlinks,
	);
	const images = imageProtocolOverride();
	const trueColor = parseBooleanCapabilityOverride(process.env.OCTOCODE_TRUE_COLOR);
	return {
		...detected,
		...(images !== undefined ? { images } : {}),
		...(trueColor !== undefined ? { trueColor } : {}),
		...(hyperlinks !== undefined ? { hyperlinks } : {}),
	};
}

export function getCapabilities(): TerminalCapabilities {
	if (!cachedCapabilities) {
		const hyperlinks = capabilityOverrides.hyperlinks;
		const capabilities = {
			...detectCapabilities(hyperlinks === undefined ? undefined : () => hyperlinks),
			...(probedImageProtocol !== undefined && imageProtocolOverride() === undefined
				? { images: probedImageProtocol }
				: {}),
			...capabilityOverrides,
		};
		// Decided here, not when a sequence is written, so `setCapabilities` in tests never depends on the ambient TMUX.
		cachedCapabilities =
			capabilities.images === "kitty" && hasTmuxSession() ? { ...capabilities, kittyPlaceholders: true } : capabilities;
	}
	return cachedCapabilities;
}

/**
 * Whether Kitty graphics go through tmux passthrough with Unicode placeholders: inside a tmux session whenever the
 * effective image protocol is Kitty, whether detected or forced with `OCTOCODE_IMAGE_PROTOCOL=kitty` or settings.
 */
export function kittyPlaceholderMode(): boolean {
	return getCapabilities().kittyPlaceholders === true;
}

/** Terminals that name themselves as 16-color (the Linux console, `ansi`, VT100/VT220, `xterm-color`, `*-16color`). */
function is16ColorTerm(term: string | undefined): boolean {
	const name = term?.toLowerCase() ?? "";
	return /^(linux|ansi|cygwin|vt100|vt220|xterm-color)$|-16color$/.test(name);
}

export function getTerminalColorMode(
	capabilities: TerminalCapabilities = getCapabilities(),
	env: Readonly<Record<string, string | undefined>> = process.env,
): TerminalColorMode {
	if (isColorDisabled(env)) return "none";
	if (capabilities.trueColor) return "truecolor";
	return is16ColorTerm(env.TERM) ? "16color" : "256color";
}

export function resetCapabilitiesCache(): void {
	cachedCapabilities = null;
	probedImageProtocol = undefined;
}

/** Override selected auto-detected capabilities. */
export function setCapabilityOverrides(overrides: Partial<TerminalCapabilities>): void {
	if (
		capabilityOverrides.images === overrides.images &&
		capabilityOverrides.trueColor === overrides.trueColor &&
		capabilityOverrides.hyperlinks === overrides.hyperlinks
	) {
		return;
	}
	capabilityOverrides = { ...overrides };
	cachedCapabilities = null;
}

/** Override the cached capabilities. Useful in tests to exercise both code paths. */
export function setCapabilities(caps: TerminalCapabilities): void {
	cachedCapabilities = caps;
}

/** Fixed-header formats need only the first few decoded bytes. Keep the full decoder for noncanonical input. */
function decodeHeader(base64Data: string, bytes: number): Buffer {
	const prefix = base64Data.slice(0, Math.ceil(bytes / 3) * 4);
	return /[^A-Za-z0-9+/_=-]/.test(prefix) ? Buffer.from(base64Data, "base64") : Buffer.from(prefix, "base64");
}

export function getPngDimensions(base64Data: string): ImageDimensions | null {
	try {
		const buffer = decodeHeader(base64Data, 24);

		if (buffer.length < 24) {
			return null;
		}

		if (buffer[0] !== 0x89 || buffer[1] !== 0x50 || buffer[2] !== 0x4e || buffer[3] !== 0x47) {
			return null;
		}

		const width = buffer.readUInt32BE(16);
		const height = buffer.readUInt32BE(20);

		return { widthPx: width, heightPx: height };
	} catch {
		return null;
	}
}

export function getJpegDimensions(base64Data: string): ImageDimensions | null {
	try {
		const buffer = Buffer.from(base64Data, "base64");

		if (buffer.length < 2) {
			return null;
		}

		if (buffer[0] !== 0xff || buffer[1] !== 0xd8) {
			return null;
		}

		let offset = 2;
		while (offset < buffer.length - 9) {
			if (buffer[offset] !== 0xff) {
				offset++;
				continue;
			}

			const marker = buffer[offset + 1];

			if (marker >= 0xc0 && marker <= 0xc2) {
				const height = buffer.readUInt16BE(offset + 5);
				const width = buffer.readUInt16BE(offset + 7);
				return { widthPx: width, heightPx: height };
			}

			if (offset + 3 >= buffer.length) {
				return null;
			}
			const length = buffer.readUInt16BE(offset + 2);
			if (length < 2) {
				return null;
			}
			offset += 2 + length;
		}

		return null;
	} catch {
		return null;
	}
}

export function getGifDimensions(base64Data: string): ImageDimensions | null {
	try {
		const buffer = decodeHeader(base64Data, 10);

		if (buffer.length < 10) {
			return null;
		}

		const sig = buffer.subarray(0, 6).toString("ascii");
		if (sig !== "GIF87a" && sig !== "GIF89a") {
			return null;
		}

		const width = buffer.readUInt16LE(6);
		const height = buffer.readUInt16LE(8);

		return { widthPx: width, heightPx: height };
	} catch {
		return null;
	}
}

export function getWebpDimensions(base64Data: string): ImageDimensions | null {
	try {
		const buffer = decodeHeader(base64Data, 30);

		if (buffer.length < 30) {
			return null;
		}

		const riff = buffer.subarray(0, 4).toString("ascii");
		const webp = buffer.subarray(8, 12).toString("ascii");
		if (riff !== "RIFF" || webp !== "WEBP") {
			return null;
		}

		const chunk = buffer.subarray(12, 16).toString("ascii");
		if (chunk === "VP8 ") {
			if (buffer.length < 30) return null;
			const width = buffer.readUInt16LE(26) & 0x3fff;
			const height = buffer.readUInt16LE(28) & 0x3fff;
			return { widthPx: width, heightPx: height };
		} else if (chunk === "VP8L") {
			if (buffer.length < 25) return null;
			const bits = buffer.readUInt32LE(21);
			const width = (bits & 0x3fff) + 1;
			const height = ((bits >> 14) & 0x3fff) + 1;
			return { widthPx: width, heightPx: height };
		} else if (chunk === "VP8X") {
			if (buffer.length < 30) return null;
			const width = (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16)) + 1;
			const height = (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16)) + 1;
			return { widthPx: width, heightPx: height };
		}

		return null;
	} catch {
		return null;
	}
}

export function getImageDimensions(base64Data: string, mimeType: string): ImageDimensions | null {
	if (mimeType === "image/png") {
		return getPngDimensions(base64Data);
	}
	if (mimeType === "image/jpeg") {
		return getJpegDimensions(base64Data);
	}
	if (mimeType === "image/gif") {
		return getGifDimensions(base64Data);
	}
	if (mimeType === "image/webp") {
		return getWebpDimensions(base64Data);
	}
	return null;
}

let imageTranscoder: ImageTranscoder | undefined;

/**
 * Register the converter used for non-PNG images on Kitty-protocol terminals, which only accept PNG.
 * Without one, such images render as text fallbacks. Renderers read it with `getImageTranscoder`.
 */
export function setImageTranscoder(transcoder: ImageTranscoder | undefined): void {
	imageTranscoder = transcoder;
	for (const listener of transcoderListeners) listener();
}

export function getImageTranscoder(): ImageTranscoder | undefined {
	return imageTranscoder;
}

const transcoderListeners = new Set<() => void>();

/** Run `listener` whenever the transcoder is replaced, so renderers can drop converted output. Returns an unsubscribe. */
export function onImageTranscoderChange(listener: () => void): () => void {
	transcoderListeners.add(listener);
	return () => transcoderListeners.delete(listener);
}

function hyperlink(text: string, url: string): string {
	if (/[\x00-\x20\x7f-\x9f]/u.test(url) || !URL.canParse(url)) return text;
	const target = /[^\x20-\x7e]/u.test(url) ? new URL(url).href : url;
	return `\x1b]8;;${target}\x1b\\${text}\x1b]8;;\x1b\\`;
}

function stripControlCharacters(text: string): string {
	return text.replace(/[\x00-\x1f\x7f-\x9f]/g, "");
}

function shortenImagePath(filename: string): string {
	const home = homedir();
	if (home && (filename === home || filename.startsWith(`${home}/`) || filename.startsWith(`${home}\\`))) {
		return `~${filename.slice(home.length)}`;
	}
	return filename;
}

/**
 * Text fallback when the terminal cannot render inline images.
 * Absolute paths are shown shortened (~/...) and, when OSC 8 hyperlinks are
 * available, linked to file:// so the full path remains openable.
 */
export function imageFallback(mimeType: string, dimensions?: ImageDimensions, filename?: string): string {
	const parts: string[] = [];
	if (filename) {
		const display = stripControlCharacters(shortenImagePath(filename));
		if (getCapabilities().hyperlinks && isAbsolute(filename)) {
			parts.push(hyperlink(display, pathToFileURL(filename).href));
		} else {
			parts.push(display);
		}
	}
	parts.push(`[${stripControlCharacters(mimeType)}]`);
	if (dimensions) parts.push(`${dimensions.widthPx}x${dimensions.heightPx}`);
	return `[Image: ${parts.join(" ")}]`;
}
