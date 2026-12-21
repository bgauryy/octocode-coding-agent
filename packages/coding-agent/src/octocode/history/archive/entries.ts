import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { formatAnchor } from "@octocodeai/octocode-contracts/evidence";
import { MESSAGES_HEADING, oneLine } from "./text.ts";
import { SEGMENT_NAME, segmentsIn } from "./segments.ts";

/**
 * The messages of a segment file as addressable entries. A segment whose header says `entryIds` (`segments.ts`) heads
 * each message `### <role> · <time> · entry <session entry id>`; only then is the id authoritative. A segment without
 * that label (its ids were not persisted) yields no entry and no anchor.
 */

interface SegmentEntry {
	/** The session entry id in the heading. */
	entry: string;
	role: string;
	time?: string;
	/** 0-based line of the heading; the message text is the lines after it up to `end` (exclusive). */
	line: number;
	end: number;
}

const HEADING = /^### (.+)$/;
const TIME = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z?$/;
const OPENING_FENCE = /^(`{3,})/;

/** The entry headings of `lines`, in order. Fenced text never counts: a message cannot fake a heading. */
function segmentEntries(lines: readonly string[]): SegmentEntry[] {
	const body = lines.indexOf(MESSAGES_HEADING);
	if (body < 0) return [];
	const entries: SegmentEntry[] = [];
	let closing: string | undefined;
	for (let at = body + 1; at < lines.length; at++) {
		const line = lines[at];
		if (closing !== undefined) {
			if (line === closing) closing = undefined;
			continue;
		}
		const fence = OPENING_FENCE.exec(line)?.[1];
		if (fence) {
			closing = fence;
			continue;
		}
		const heading = HEADING.exec(line)?.[1];
		if (heading === undefined) continue;
		const parts = heading.split(" · ");
		const entry = parts.find((part) => part.startsWith("entry "))?.slice("entry ".length);
		if (entry === undefined) continue;
		const time = parts.slice(1).find((part) => TIME.test(part));
		entries.push({ entry, role: parts[0], ...(time ? { time } : {}), line: at, end: lines.length });
	}
	for (let index = 0; index + 1 < entries.length; index++) entries[index].end = entries[index + 1].line;
	return entries;
}

const MAX_SEGMENT_ENTRY_BYTES = 2 * 1024 * 1024;

/** Stream a segment file and extract the single message entry matching `id` without buffering the whole file. */
export async function streamSegmentEntry(
	file: string,
	id: string,
	signal?: AbortSignal,
): Promise<{ role: string; time?: string; text: string } | undefined> {
	const wanted = oneLine(id);
	const stream = fs.createReadStream(file, { encoding: "utf8" });
	const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
	let inBody = false;
	let closing: string | undefined;
	let active: { role: string; time?: string; lines: string[]; bytes: number } | undefined;
	try {
		for await (const line of rl) {
			signal?.throwIfAborted();
			if (!inBody) {
				if (line === MESSAGES_HEADING) inBody = true;
				continue;
			}
			if (closing !== undefined) {
				if (line === closing) closing = undefined;
				if (active && active.bytes < MAX_SEGMENT_ENTRY_BYTES) {
					active.lines.push(line);
					active.bytes += Buffer.byteLength(line) + 1;
				}
				continue;
			}
			const fence = OPENING_FENCE.exec(line)?.[1];
			if (fence) {
				closing = fence;
				if (active && active.bytes < MAX_SEGMENT_ENTRY_BYTES) {
					active.lines.push(line);
					active.bytes += Buffer.byteLength(line) + 1;
				}
				continue;
			}
			const heading = HEADING.exec(line)?.[1];
			if (heading !== undefined) {
				const parts = heading.split(" · ");
				const entry = parts.find((part) => part.startsWith("entry "))?.slice("entry ".length);
				if (entry !== undefined) {
					if (active) break;
					if (entry === wanted) {
						const time = parts.slice(1).find((part) => TIME.test(part));
						active = { role: parts[0], ...(time ? { time } : {}), lines: [], bytes: 0 };
					}
					continue;
				}
			}
			if (active && active.bytes < MAX_SEGMENT_ENTRY_BYTES) {
				active.lines.push(line);
				active.bytes += Buffer.byteLength(line) + 1;
			}
		}
		return active
			? { role: active.role, ...(active.time ? { time: active.time } : {}), text: active.lines.join("\n").trim() }
			: undefined;
	} finally {
		rl.close();
		stream.destroy();
	}
}

/**
 * The anchors of the messages that contain the 0-based `hitLines` of segment `file`, in line order, without repeats:
 * empty unless the file is a segment whose header declares authoritative entry ids.
 */
export function hitAnchors(file: string, hitLines: readonly number[]): string[] {
	const name = path.basename(file);
	const n = SEGMENT_NAME.exec(name)?.[1];
	if (n === undefined || hitLines.length === 0) return [];
	const segment = segmentsIn(path.dirname(file), [{ n: Number(n), name }])[0];
	if (!segment?.entryIds || segment.session === "?") return [];
	let lines: string[];
	try {
		lines = fs.readFileSync(file, "utf8").split("\n");
	} catch {
		return [];
	}
	const entries = segmentEntries(lines);
	const anchors = new Set<string>();
	for (const hit of [...hitLines].sort((a, b) => a - b)) {
		const owner = entries.findLast((entry) => entry.line <= hit);
		if (owner && hit < owner.end)
			anchors.add(
				formatAnchor({ kind: "archive", sessionId: segment.session, segment: segment.n, entryId: owner.entry }),
			);
	}
	return [...anchors];
}
