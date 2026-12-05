import { asRecord, isRecord } from "@octocodeai/octocode-contracts/guards";
import { normalizeWorkspaceFileAnchor, parseFileAnchor } from "./anchors.ts";
import { CLEARED_RESULTS_TYPE } from "./cleared-results.ts";
import { contextMessages, type MessageRef } from "./context-messages.ts";
import { appliedFileOutcomes } from "./file-outcomes.ts";
import { readPaths, resolveToolPath } from "./home.ts";
import { recordedLocalReads } from "./local-reads.ts";

const DEFAULT_MAX_ANCHORS = 8;
const RESTORED_FILES_CUSTOM_TYPE = "octocode-restored-files";

/** Minimal session-context duck type so `shared/` never imports `core/features/`. */
export interface AnchorSessionContext {
	readonly cwd: string;
	readonly sessionManager: {
		buildSessionProjection?: () => {
			entries: readonly { sourceEntry: { id: string }; messages: readonly unknown[] }[];
		};
		getBranch?: () => readonly unknown[];
	};
}

interface TouchedAnchor {
	file: string;
	at: number | undefined;
	startLine?: number;
	endLine?: number;
}

function collectClearedIds(branch: readonly unknown[]): Set<string> {
	const cleared = new Set<string>();
	for (const entry of branch) {
		if (
			!isRecord(entry) ||
			entry.type !== "custom" ||
			entry.customType !== CLEARED_RESULTS_TYPE ||
			!isRecord(entry.data) ||
			!Array.isArray(entry.data.results)
		)
			continue;
		for (const res of entry.data.results) {
			if (isRecord(res) && typeof res.id === "string") cleared.add(res.id);
		}
	}
	return cleared;
}

function collectTouchedFiles(
	messages: readonly MessageRef[],
	cwd: string,
	cleared: ReadonlySet<string>,
): TouchedAnchor[] {
	const calls = new Map<string, Record<string, unknown>>();
	const shown = new Set<string>();
	for (const { message } of messages) {
		if (!isRecord(message)) continue;
		if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const part of message.content) {
				if (isRecord(part) && part.type === "toolCall" && typeof part.id === "string" && isRecord(part.arguments)) {
					calls.set(part.id, part.arguments);
				}
			}
		} else if (message.role === "toolResult" && !cleared.has(String(message.toolCallId))) {
			shown.add(String(message.toolCallId));
		}
	}

	const latest = new Map<string, TouchedAnchor>();
	for (const { message } of messages) {
		if (!isRecord(message)) continue;
		if (message.role === "custom" && message.customType === RESTORED_FILES_CUSTOM_TYPE) {
			const at = typeof message.timestamp === "number" ? message.timestamp : undefined;
			const details = asRecord(message.details);
			const restored = Array.isArray(details.files) ? details.files : [];
			const worked = new Map(
				(Array.isArray(details.worked) ? details.worked : []).flatMap((entry) =>
					isRecord(entry) && typeof entry.file === "string" ? [[entry.file, entry] as const] : [],
				),
			);
			for (const file of restored) {
				if (typeof file !== "string") continue;
				const work = worked.get(file);
				const line = typeof work?.line === "number" && work.line >= 1 ? work.line : undefined;
				latest.set(file, { file, at, ...(line ? { startLine: line } : {}) });
			}
			continue;
		}
		if (message.role !== "toolResult") continue;
		// A failed `file` or `edit` batch still names the changes it applied (`shared/` names them: it imports no host code).
		const change = message.toolName === "file" || message.toolName === "edit";
		if (message.isError === true && !change) continue;
		const unchangedOf = isRecord(message.details) ? message.details.unchangedOf : undefined;
		if (cleared.has(String(message.toolCallId)) || (typeof unchangedOf === "string" && !shown.has(unchangedOf)))
			continue;
		const at = typeof message.timestamp === "number" ? message.timestamp : undefined;
		for (const read of recordedLocalReads(message.details)) {
			latest.set(read.file, {
				file: read.file,
				at,
				...(read.lines ? { startLine: read.lines[0], endLine: read.lines[1] } : {}),
			});
		}
		const tool = String(message.toolName);
		if (tool === "read") {
			const args = calls.get(String(message.toolCallId));
			if (args) {
				const offset = typeof args.offset === "number" && args.offset >= 1 ? Math.floor(args.offset) : undefined;
				const limit = typeof args.limit === "number" && args.limit >= 1 ? Math.floor(args.limit) : undefined;
				for (const file of readPaths(tool, args, cwd)) {
					latest.set(file, {
						file,
						at,
						...(offset ? { startLine: offset, ...(limit ? { endLine: offset + limit - 1 } : {}) } : {}),
					});
				}
			}
		} else if (change) {
			for (const outcome of appliedFileOutcomes(message.details)) {
				const changed = typeof outcome.diff === "string" ? /^[+-]\s*(\d+) /m.exec(outcome.diff) : null;
				const startLine = changed ? Number(changed[1]) : undefined;
				const file = resolveToolPath(cwd, outcome.path);
				latest.set(file, {
					file,
					at,
					...(startLine && startLine >= 1 ? { startLine } : {}),
				});
			}
		}
	}
	return [...latest.values()];
}

function formatTouchedAnchors(entries: TouchedAnchor[], cwd: string, limit: number): string[] {
	const sorted = entries.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
	const out: string[] = [];
	const seenPaths = new Set<string>();
	for (const entry of sorted) {
		if (out.length >= limit) break;
		const suffix =
			entry.startLine && entry.startLine >= 1
				? entry.endLine && entry.endLine > entry.startLine
					? `:${entry.startLine}-${entry.endLine}`
					: `:${entry.startLine}`
				: "";
		const normalized = normalizeWorkspaceFileAnchor(`${entry.file}${suffix}`, cwd);
		if (!normalized) continue;
		const parsed = parseFileAnchor(normalized);
		if (!parsed || seenPaths.has(parsed.path)) continue;
		seenPaths.add(parsed.path);
		out.push(normalized);
	}
	return out;
}

/**
 * Extracts workspace-relative file anchors from raw branch entries (`sessionManager.getBranch()`), ordered most
 * recently touched first.
 */
export function extractBranchFileAnchors(
	branch: readonly unknown[],
	cwd: string,
	limit = DEFAULT_MAX_ANCHORS,
): string[] {
	if (!cwd || limit <= 0 || branch.length === 0) return [];
	try {
		const messages: MessageRef[] = branch.flatMap((entry) =>
			isRecord(entry) && entry.type === "message" && typeof entry.id === "string" && entry.message !== undefined
				? [{ id: entry.id, message: entry.message }]
				: [],
		);
		if (messages.length === 0) return [];
		const cleared = collectClearedIds(branch);
		return formatTouchedAnchors(collectTouchedFiles(messages, cwd, cleared), cwd, limit);
	} catch {
		return [];
	}
}

/**
 * Extracts workspace-relative file anchors from files read or edited on the current session branch, ordered most
 * recently touched first.
 */
export function extractSessionFileAnchors(
	ctx: AnchorSessionContext,
	cwd: string,
	limit = DEFAULT_MAX_ANCHORS,
): string[] {
	if (!cwd || limit <= 0) return [];
	try {
		const sm = ctx.sessionManager;
		const branch = typeof sm?.getBranch === "function" ? sm.getBranch() : [];
		let messages: MessageRef[] =
			typeof sm?.buildSessionProjection === "function"
				? contextMessages({ sessionManager: { buildSessionProjection: () => sm.buildSessionProjection!() } })
				: [];
		if (messages.length === 0 && branch.length > 0) {
			messages = branch.flatMap((entry) =>
				isRecord(entry) && entry.type === "message" && typeof entry.id === "string" && entry.message !== undefined
					? [{ id: entry.id, message: entry.message }]
					: [],
			);
		}
		if (messages.length === 0) return [];
		const cleared = collectClearedIds(branch);
		return formatTouchedAnchors(collectTouchedFiles(messages, ctx.cwd, cleared), cwd, limit);
	} catch {
		return [];
	}
}
