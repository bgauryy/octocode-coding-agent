import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { parseSessionEntryLine } from "./entries.ts";
import type { FileEntry } from "./types.ts";

const FIRST_WINDOW = 256 * 1024;
const MAX_WINDOW = 4 * 1024 * 1024;

/**
 * The complete records at the end of a session file, as stored (the codec is not applied: only fields a line stores whole
 * may be read from them). Reads the last 256 KiB, drops a first line the window cuts, and doubles the window up to 4 MiB
 * until `enough` accepts the records; the result is whatever the largest window held. Oldest first.
 */
export function readTailRecords(file: string, enough: (records: readonly FileEntry[]) => boolean): FileEntry[] {
	const fd = openSync(file, "r");
	try {
		const size = fstatSync(fd).size;
		for (let window = FIRST_WINDOW; ; window *= 2) {
			const length = Math.min(window, size);
			const start = size - length;
			const buffer = Buffer.allocUnsafe(length);
			let filled = 0;
			while (filled < length) {
				const read = readSync(fd, buffer, filled, length - filled, start + filled);
				if (read === 0) break;
				filled += read;
			}
			let text = buffer.subarray(0, filled);
			if (start > 0) {
				const cut = text.indexOf(10);
				text = cut === -1 ? text.subarray(filled) : text.subarray(cut + 1);
			}
			const records: FileEntry[] = [];
			for (const line of text.toString("utf8").split("\n")) {
				const record = parseSessionEntryLine(line);
				if (record) records.push(record);
			}
			if (start === 0 || window >= MAX_WINDOW || enough(records)) return records;
		}
	} finally {
		closeSync(fd);
	}
}
