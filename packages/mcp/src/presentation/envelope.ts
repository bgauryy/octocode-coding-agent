import { plural } from "@octocodeai/octocode-common/clip";
import { isRecord } from "@octocodeai/octocode-contracts/guards";

const num = (value: unknown): number | undefined =>
	typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

interface Tally {
	/** Lines read, and the files they came from. */
	lines: number;
	reads: number;
	/** The one slice `from-to of total`, kept while a single read is seen. */
	slice?: string;
	matches: number;
	files: number;
	searches: number;
	filesSeen: boolean;
	treeFiles: number;
	treeDirs: number;
	trees: number;
}

function slice(entry: Record<string, unknown>): { lines: number; slice?: string } | undefined {
	const total = num(entry.totalLines);
	const page = isRecord(entry.pagination) ? entry.pagination : undefined;
	const source = isRecord(entry.source) ? entry.source : undefined;
	const offset = num(page?.offset);
	const length = num(page?.length);
	if (offset !== undefined && length !== undefined && total !== undefined)
		return { lines: length, slice: `${offset + 1}-${offset + length} of ${total}` };
	const start = num(source?.startLine);
	const end = num(source?.endLine);
	if (start !== undefined && end !== undefined && total !== undefined)
		return { lines: end - start + 1, slice: `${start}-${end} of ${total}` };
	return total === undefined ? undefined : { lines: total };
}

function add(tally: Tally, entry: Record<string, unknown>): boolean {
	const summary = isRecord(entry.summary) ? entry.summary : entry;
	const treeFiles = num(summary.fileCount);
	const treeDirs = num(summary.dirCount);
	const read = slice(entry);
	if (read) {
		tally.lines += read.lines;
		tally.reads += 1;
		tally.slice = tally.reads === 1 ? read.slice : undefined;
		return true;
	}
	const matches = num(entry.matchCount) ?? (Array.isArray(entry.matches) ? entry.matches.length : undefined);
	if (matches !== undefined) {
		const files = num(entry.matchedFiles) ?? (Array.isArray(entry.files) ? entry.files.length : num(entry.fileCount));
		tally.matches += matches;
		tally.searches += 1;
		if (files !== undefined) {
			tally.files += files;
			tally.filesSeen = true;
		}
		return true;
	}
	if (treeFiles !== undefined || treeDirs !== undefined) {
		tally.treeFiles += treeFiles ?? 0;
		tally.treeDirs += treeDirs ?? 0;
		tally.trees += 1;
		return true;
	}
	return false;
}

/**
 * A one-line outcome of a server's result, read from its shape (a file slice, search hits, a tree) and never from a
 * tool's name: `Read 1-80 of 240 lines`, `14 matches in 4 files`, `38 files · 6 dirs`. Undefined for any other shape.
 */
export function summarizeEnvelope(input: unknown): string | undefined {
	if (!isRecord(input)) return undefined;
	const tally: Tally = {
		lines: 0,
		reads: 0,
		matches: 0,
		files: 0,
		searches: 0,
		filesSeen: false,
		treeFiles: 0,
		treeDirs: 0,
		trees: 0,
	};
	let failed = 0;
	let entries = 1;
	let understood = false;
	if (Array.isArray(input.results)) {
		const results = input.results.filter(isRecord);
		entries = results.length;
		for (const entry of results) {
			if (entry.status === "error") {
				failed += 1;
				continue;
			}
			const body = isRecord(entry.data) ? entry.data : entry;
			if (add(tally, body)) understood = true;
		}
	} else {
		understood = add(tally, isRecord(input.data) ? input.data : input);
	}
	if (!understood) return undefined;
	const parts: string[] = [];
	if (tally.reads > 0)
		parts.push(
			tally.reads === 1 && tally.slice
				? `Read ${tally.slice} lines`
				: tally.reads === 1
					? `Read ${tally.lines} lines`
					: `Read ${tally.lines} lines in ${plural(tally.reads, "file")}`,
		);
	if (tally.searches > 0) {
		const matches = tally.matches === 1 ? "1 match" : `${tally.matches} matches`;
		parts.push(`${matches}${tally.matches > 0 && tally.filesSeen ? ` in ${plural(tally.files, "file")}` : ""}`);
	}
	if (tally.trees > 0) parts.push(`${plural(tally.treeFiles, "file")} · ${plural(tally.treeDirs, "dir")}`);
	if (failed > 0 && entries > 1) parts.push(`${failed} failed`);
	return parts.join(" · ");
}

/** The envelope of a converted result: its `structuredContent` the server sent, else its text when that is one JSON document. */
export function envelopeOf(structured: unknown, text: string): unknown {
	if (isRecord(structured) && structured.structuredContent !== undefined) return structured.structuredContent;
	if (isRecord(structured) && (Array.isArray(structured.results) || "data" in structured)) return structured;
	if (!text.startsWith("{")) return undefined;
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}
