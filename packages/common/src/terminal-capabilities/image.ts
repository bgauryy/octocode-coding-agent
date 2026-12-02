import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { wrapTmuxPassthrough } from "../multiplexer.ts";
import type { ImageTranscoder } from "../terminal-types.ts";
import { getCapabilities, kittyPlaceholderMode } from "./capabilities.ts";
import type { ImageDimensions } from "./dimensions.ts";

let imageTranscoder: ImageTranscoder | undefined;
const transcoderListeners = new Set<() => void>();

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

/** Run `listener` whenever the transcoder is replaced, so renderers can drop converted output. Returns an unsubscribe. */
export function onImageTranscoderChange(listener: () => void): () => void {
	transcoderListeners.add(listener);
	return () => transcoderListeners.delete(listener);
}

/** Emit one Kitty APC, wrapped in tmux passthrough when images run under tmux. */
function kittyOut(sequence: string): string {
	return kittyPlaceholderMode() ? wrapTmuxPassthrough(sequence) : sequence;
}

/**
 * Largest escaped payload put in one tmux passthrough envelope. tmux drops a single escape sequence longer than its
 * input buffer: `input-buffer-size`, whose default and minimum is `INPUT_BUF_DEFAULT_SIZE` (1048576 bytes, tmux.h).
 * This leaves room for the `ESC P tmux;` envelope.
 */
export const TMUX_PASSTHROUGH_LIMIT = 1_000_000;

function escapedLength(sequence: string): number {
	return sequence.length + sequence.split("\x1b").length - 1;
}

function kittyOutChunks(sequences: string[]): string {
	if (!kittyPlaceholderMode()) return sequences.join("");
	const envelopes: string[] = [];
	let group = "";
	let groupLength = 0;
	for (const sequence of sequences) {
		const length = escapedLength(sequence);
		if (group && groupLength + length > TMUX_PASSTHROUGH_LIMIT) {
			envelopes.push(wrapTmuxPassthrough(group));
			group = "";
			groupLength = 0;
		}
		group += sequence;
		groupLength += length;
	}
	if (group) envelopes.push(wrapTmuxPassthrough(group));
	return envelopes.join("");
}

/**
 * Generate a random image ID for Kitty graphics protocol.
 * Uses random IDs to avoid collisions between different module instances.
 */
export function allocateImageId(): number {
	const limit = kittyPlaceholderMode() ? 0xffffff : 0xffffffff;
	return Math.floor(Math.random() * (limit - 1)) + 1;
}

export function encodeKitty(
	base64Data: string,
	options: {
		columns?: number;
		rows?: number;
		imageId?: number;
		/** Whether Kitty should apply its default cursor movement after placement. Default: true. */
		moveCursor?: boolean;
		/** Create a virtual placement for Unicode placeholders (`U=1`) instead of drawing at the cursor. */
		virtual?: boolean;
	} = {},
): string {
	const CHUNK_SIZE = 4096;
	const params: string[] = ["a=T", "f=100", "q=2"];

	if (options.moveCursor === false && !options.virtual) params.push("C=1");
	if (options.virtual) params.push("U=1");
	if (options.columns) params.push(`c=${options.columns}`);
	if (options.rows) params.push(`r=${options.rows}`);
	if (options.imageId) params.push(`i=${options.imageId}`);

	if (base64Data.length <= CHUNK_SIZE) {
		return kittyOut(`\x1b_G${params.join(",")};${base64Data}\x1b\\`);
	}

	const chunks: string[] = [];
	let offset = 0;
	let isFirst = true;

	while (offset < base64Data.length) {
		const chunk = base64Data.slice(offset, offset + CHUNK_SIZE);
		const isLast = offset + CHUNK_SIZE >= base64Data.length;

		if (isFirst) {
			chunks.push(`\x1b_G${params.join(",")},m=1;${chunk}\x1b\\`);
			isFirst = false;
		} else if (isLast) {
			chunks.push(`\x1b_Gm=0;${chunk}\x1b\\`);
		} else {
			chunks.push(`\x1b_Gm=1;${chunk}\x1b\\`);
		}

		offset += CHUNK_SIZE;
	}

	return kittyOutChunks(chunks);
}

export function deleteKittyImage(imageId: number): string {
	return kittyOut(`\x1b_Ga=d,d=I,i=${imageId},q=2\x1b\\`);
}

export function deleteAllKittyImages(): string {
	return kittyOut("\x1b_Ga=d,d=A,q=2\x1b\\");
}

export function deleteAllKittyPlacements(): string {
	return kittyOut("\x1b_Ga=d,d=a,q=2\x1b\\");
}

export function encodeITerm2(
	base64Data: string,
	options: {
		width?: number | string;
		height?: number | string;
		name?: string;
		preserveAspectRatio?: boolean;
		inline?: boolean;
	} = {},
): string {
	const params: string[] = [
		`inline=${options.inline !== false ? 1 : 0}`,
		`size=${Buffer.byteLength(base64Data, "base64")}`,
	];

	if (options.width !== undefined) params.push(`width=${options.width}`);
	if (options.height !== undefined) params.push(`height=${options.height}`);
	if (options.name) {
		params.push(`name=${Buffer.from(options.name).toString("base64")}`);
	}
	if (options.preserveAspectRatio === false) {
		params.push("preserveAspectRatio=0");
	}

	return `\x1b]1337;File=${params.join(";")}:${base64Data}\x07`;
}

export function hyperlink(text: string, url: string, id?: string): string {
	if (/[\x00-\x20\x7f-\x9f]/u.test(url) || !URL.canParse(url)) return text;
	const params = id && /^[A-Za-z0-9_-]{1,100}$/.test(id) ? `id=${id}` : "";
	const target = /[^\x20-\x7e]/u.test(url) ? new URL(url).href : url;
	return `\x1b]8;${params};${target}\x1b\\${text}\x1b]8;;\x1b\\`;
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
