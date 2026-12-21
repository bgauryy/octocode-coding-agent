import { normalizeToLF } from "../../../core/tools/edit-diff.ts";
import { sha256 } from "@octocodeai/octocode-common/atomic-file";
import type { FileGuard } from "./guard.ts";
import type { FileQuery } from "./queries.ts";

/** Bound repeated-line scans; ordinary contextual edits remain available when a wider block is needed. */
const MAX_CONTEXT_LINES = 128;

/** Name the first malformed field of an anchored edit, with its fix; undefined when the shape is valid. */
function anchorShapeError(edit: NonNullable<FileQuery["edits"]>[number]): string | undefined {
	if (edit.line === undefined)
		return "sourceSha256 needs line (the 1-based line of oldText); add line or drop sourceSha256.";
	if (edit.sourceSha256 === undefined)
		return "line needs sourceSha256 (the sha256 from the complete read of this file); add it or drop line.";
	if (!Number.isSafeInteger(edit.line) || edit.line < 1) return "line must be an integer of at least 1.";
	if (!/^[a-f0-9]{64}$/.test(edit.sourceSha256))
		return "sourceSha256 must be 64 lowercase hex characters, the digest from the complete read.";
	if (edit.replaceAll) return "replaceAll cannot be combined with line; drop replaceAll or drop line and sourceSha256.";
	if (/[\r\n]/.test(edit.oldText))
		return "oldText must be the single complete line at line; for a multi-line change use an edit without line.";
	if (edit.newText.includes("\r")) return "newText must not contain a carriage return; use \\n line breaks.";
	return undefined;
}

/** Resolve optional exact complete-line anchors into the existing text edit contract. No writing occurs here. */
export function resolveAnchoredEdits(query: FileQuery, data: Buffer, guard: FileGuard, file: string): FileQuery {
	if (query.type !== "edit" || !query.edits?.some((edit) => edit.line !== undefined || edit.sourceSha256 !== undefined))
		return query;
	for (const edit of query.edits) {
		if (edit.line === undefined && edit.sourceSha256 === undefined) continue;
		const bad = anchorShapeError(edit);
		if (bad) throw new Error(`${query.path}: invalid anchored edit: ${bad}`);
	}
	const fresh = (): never => {
		throw new Error(
			`${query.path}: anchored edit source or line is ambiguous or stale. Read the complete file again before editing it.`,
		);
	};
	const digest = sha256(data);
	if (guard.wholeReadDigest(file) !== digest) fresh();
	let source: string;
	try {
		source = new TextDecoder("utf-8", { fatal: true }).decode(data);
	} catch {
		return fresh();
	}
	if (source.startsWith("\ufeff")) source = source.slice(1);
	// The existing engine restores one detected line ending. Reject mixed endings to avoid rewriting untouched lines.
	const crlf = source.includes("\r\n");
	if (source.replace(/\r\n/g, "").includes("\r") || (crlf && source.replace(/\r\n/g, "").includes("\n"))) fresh();
	const normalized = normalizeToLF(source);
	const lines = normalized.split("\n");
	if (normalized.endsWith("\n")) lines.pop();
	const isUnique = (value: string): boolean => {
		if (!value) return false;
		const idx = normalized.indexOf(value);
		return idx !== -1 && normalized.indexOf(value, idx + 1) === -1;
	};
	const widen = (startFirst: number, startLast: number): { first: number; last: number; oldText: string } => {
		let first = startFirst;
		let last = startLast;
		let oldText = lines.slice(first, last + 1).join("\n");
		while (!isUnique(oldText) && (first > 0 || last < lines.length - 1)) {
			if (last - first + 1 >= MAX_CONTEXT_LINES) fresh();
			if (first > 0) first--;
			if (last < lines.length - 1 && last - first + 1 < MAX_CONTEXT_LINES) last++;
			oldText = lines.slice(first, last + 1).join("\n");
		}
		if (!isUnique(oldText)) fresh();
		return { first, last, oldText };
	};
	type ResolvedAnchored = {
		slot: number;
		at: number;
		newText: string;
		first: number;
		last: number;
		duplicateAt: boolean;
	};
	const seenAt = new Map<number, ResolvedAnchored>();
	const anchored: ResolvedAnchored[] = [];
	const slots: Array<{ kind: "plain"; edit: NonNullable<FileQuery["edits"]>[number] } | { kind: "anchored" }> = [];
	for (const edit of query.edits) {
		if (edit.line === undefined && edit.sourceSha256 === undefined) {
			slots.push({ kind: "plain", edit });
			continue;
		}
		// The digest of an earlier version is accepted only through this tool's own edits since, at the line they moved it to.
		const line = edit.sourceSha256 === digest ? edit.line! : guard.ownLine(file, edit.sourceSha256!, edit.line!);
		if (line === undefined || lines[line - 1] !== edit.oldText) fresh();
		const at = line! - 1;
		const { first, last } = widen(at, at);
		const prior = seenAt.get(at);
		if (prior) prior.duplicateAt = true;
		const item: ResolvedAnchored = {
			slot: slots.length,
			at,
			newText: edit.newText,
			first,
			last,
			duplicateAt: prior !== undefined,
		};
		if (!prior) seenAt.set(at, item);
		slots.push({ kind: "anchored" });
		anchored.push(item);
	}
	anchored.sort((a, b) => a.at - b.at || a.slot - b.slot);
	const groups: Array<{ slot: number; first: number; last: number; targets: ResolvedAnchored[] }> = [];
	for (const item of anchored) {
		const prev = groups.at(-1);
		if (prev && !item.duplicateAt && !prev.targets[0].duplicateAt && prev.last >= item.first) {
			prev.first = Math.min(prev.first, item.first);
			prev.last = Math.max(prev.last, item.last);
			prev.targets.push(item);
		} else {
			groups.push({ slot: item.slot, first: item.first, last: item.last, targets: [item] });
		}
	}
	const bySlot = new Map<number, { oldText: string; newText: string }>();
	for (const group of groups) {
		const { first, last, oldText } = widen(group.first, group.last);
		const replacement = lines.slice(first, last + 1);
		for (const target of group.targets) replacement[target.at - first] = target.newText;
		bySlot.set(group.slot, { oldText, newText: replacement.join("\n") });
	}
	const edits = slots.flatMap((entry, index) => {
		if (entry.kind === "plain") return [entry.edit];
		const built = bySlot.get(index);
		return built ? [built] : [];
	});
	return { ...query, edits };
}
