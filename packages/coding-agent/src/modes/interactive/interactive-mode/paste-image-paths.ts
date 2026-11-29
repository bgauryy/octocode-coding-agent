/**
 * Pasted image paths. A terminal drop arrives as bracketed-paste text: a path, quoted, with backslash-escaped spaces
 * or as a file:// URL, several separated by spaces. When every token is an existing image file, the paste becomes
 * those absolute paths (one shell-quoted token each); the prompt attaches them as images at submit, like a Ctrl+V image.
 */

import { stat } from "node:fs/promises";
import { extname } from "node:path";
import { resolveCandidate, splitPathWords } from "../../../core/agent-session/prompt-image-paths.ts";
import { quoteIfNeeded } from "./helpers.ts";
import type { InteractiveModeHost } from "./host.ts";

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
/** A pasted path is short; anything longer is prose or a log. */
const MAX_PASTE_LENGTH = 4096;

/** The absolute image path a word names, by name alone: no file system access. */
function imageCandidate(word: string, cwd: string): string | undefined {
	try {
		const path = resolveCandidate(word, cwd);
		return path && IMAGE_EXTENSIONS.has(extname(path).toLowerCase()) ? path : undefined;
	} catch {
		return undefined;
	}
}

async function isFile(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isFile();
	} catch {
		return false;
	}
}

/** The image paths a paste names by name, or undefined when any part of it cannot be one. */
function pastedImageCandidates(text: string, cwd: string): { whole?: string; words: string[] } | undefined {
	const trimmed = text.trim();
	if (!trimmed || trimmed.length > MAX_PASTE_LENGTH || /\p{Cc}/u.test(trimmed.replace(/\s/g, ""))) return undefined;
	// An unquoted path with raw spaces is one file; otherwise the words are separate paths.
	const whole = imageCandidate(trimmed, cwd);
	const words: string[] = [];
	for (const word of splitPathWords(trimmed) ?? []) {
		const path = imageCandidate(word, cwd);
		if (!path) {
			if (whole) {
				words.length = 0;
				break;
			}
			return undefined;
		}
		words.push(path);
	}
	if (!whole && words.length === 0) return undefined;
	return { ...(whole ? { whole } : {}), words };
}

/** The existing image files a paste names, or undefined when any part of it is not one. */
async function pastedImagePaths(text: string, cwd: string): Promise<string[] | undefined> {
	const candidates = pastedImageCandidates(text, cwd);
	if (!candidates) return undefined;
	if (candidates.whole && (await isFile(candidates.whole))) return [candidates.whole];
	if (candidates.words.length === 0) return undefined;
	const exist = await Promise.all(candidates.words.map(isFile));
	return exist.every(Boolean) ? candidates.words : undefined;
}

type PasteHost = Pick<InteractiveModeHost, "session" | "showWarning" | "showStatus">;

/**
 * The text to insert for a paste, or undefined to leave the paste as it is. With a model that takes no images the
 * paste stays text and one hint says why.
 */
export function rewritePastedImagePaths(host: PasteHost, text: string): Promise<string | undefined> | undefined {
	const cwd = host.session.sessionManager.getCwd();
	// Most pastes are prose: decided by name, with no file system access and no delay.
	if (!pastedImageCandidates(text, cwd)) return undefined;
	return pastedImagePaths(text, cwd).then((paths) => insertion(host, paths));
}

function insertion(host: PasteHost, paths: string[] | undefined): string | undefined {
	if (!paths) return undefined;
	if (!host.session.model?.input.includes("image")) {
		host.showWarning("This model cannot take images: the pasted path stays text.");
		return undefined;
	}
	host.showStatus(`${paths.length === 1 ? "1 image attaches" : `${paths.length} images attach`} when you send.`);
	return paths.map(quoteIfNeeded).join(" ");
}
