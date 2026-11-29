/**
 * Image files the user names: path resolution and magic-byte detection shared by `@file` arguments and image paths
 * in typed prompts.
 */

import { open, readFile, stat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { detectSupportedImageMimeTypeFromFile } from "@octocodeai/octocode-ai/utils/mime";
import { resolveReadPath } from "./tools/path-utils.ts";

/** Absolute path for a path the user typed: `~`, cwd-relative, a leading `@`, and macOS screenshot name variants. */
export function resolveUserFilePath(input: string, cwd: string): string {
	return resolve(resolveReadPath(input, cwd));
}

/** A regular file whose leading bytes are a supported image; `read` loads its bytes. */
export interface ImageFile {
	mimeType: string;
	size: number;
	read(): Promise<Buffer>;
}

/** The file as an image, or undefined when it is not a regular file or not a supported image. Throws on read errors. */
export async function openImageFile(path: string): Promise<ImageFile | undefined> {
	const stats = await stat(path);
	if (!stats.isFile() || stats.size === 0) return undefined;
	const mimeType = await detectSupportedImageMimeTypeFromFile(path);
	if (!mimeType) return undefined;
	return { mimeType, size: stats.size, read: () => readFile(path) };
}

/** Largest document read into a prompt; providers cap a request near this size. */
export const MAX_DOCUMENT_BYTES = 20 * 1024 * 1024;

/** A regular file whose leading bytes mark it as a PDF; `read` loads its bytes. */
export interface DocumentFile {
	mimeType: "application/pdf";
	name: string;
	size: number;
	read(): Promise<Buffer>;
}

/** PDF readers accept the `%PDF-` marker anywhere in the first kilobyte. */
const PDF_MARKER_WINDOW = 1024;

/** The file as a PDF document, or undefined when it is not a regular file or does not start like a PDF. Throws on read errors. */
export async function openDocumentFile(path: string): Promise<DocumentFile | undefined> {
	const stats = await stat(path);
	if (!stats.isFile() || stats.size === 0) return undefined;
	const handle = await open(path, "r");
	try {
		const head = Buffer.alloc(Math.min(PDF_MARKER_WINDOW, stats.size));
		await handle.read(head, 0, head.length, 0);
		if (!head.includes("%PDF-")) return undefined;
	} finally {
		await handle.close();
	}
	return { mimeType: "application/pdf", name: basename(path), size: stats.size, read: () => readFile(path) };
}
