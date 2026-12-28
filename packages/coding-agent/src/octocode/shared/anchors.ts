import fs from "node:fs";
import path from "node:path";

/** Maximum file-anchor sources retained on a single memory, backlog item, or compaction summary. */
const DEFAULT_MAX_ANCHORS = 8;

/** Maximum `fs.existsSync` checks performed across returned hits in one search or injection pass. */
const MAX_ANCHOR_EXISTENCE_CHECKS = 10;

/** Maximum candidate tokens stat-checked while auto-extracting file anchors from note text. */
const MAX_TEXT_PROBES = 40;

/** A validated workspace-relative file location anchor (`path`, optional `startLine` / `endLine`, optional `stale`). */
export interface RecordAnchor {
	path: string;
	startLine?: number;
	endLine?: number;
	stale?: boolean;
}

/** Shared counter bounding `fs.existsSync` checks across one recall/search render. */
export interface AnchorCheckBudget {
	remaining: number;
}

export const newAnchorCheckBudget = (limit = MAX_ANCHOR_EXISTENCE_CHECKS): AnchorCheckBudget => ({
	remaining: limit,
});

const LINE_SUFFIX = /^(.*?):([1-9]\d*)(?:-([1-9]\d*))?$/;
const HAS_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const WINDOWS_DRIVE = /^[A-Za-z]:[\\/]/;
const BAD_PATH_CHARS = /[\s"'`<>?*|:\0-\x1f]/;
const FILE_WITH_EXT = /^[^/]+\.[A-Za-z0-9]{1,10}$/;

function splitLineSuffix(raw: string): { rawPath: string; startLine?: number; endLine?: number } | undefined {
	const match = LINE_SUFFIX.exec(raw);
	if (!match) return { rawPath: raw };
	const startLine = Number(match[2]);
	const endLine = match[3] ? Number(match[3]) : undefined;
	if (!Number.isSafeInteger(startLine) || startLine < 1) return undefined;
	if (endLine !== undefined && (!Number.isSafeInteger(endLine) || endLine < startLine)) return undefined;
	return { rawPath: match[1], startLine, ...(endLine !== undefined ? { endLine } : {}) };
}

/** Formats a structured `RecordAnchor` into its canonical POSIX `path[:start[-end]]` string. */
export function formatFileAnchor(anchor: RecordAnchor): string {
	if (anchor.startLine === undefined) return anchor.path;
	if (anchor.endLine !== undefined && anchor.endLine !== anchor.startLine)
		return `${anchor.path}:${anchor.startLine}-${anchor.endLine}`;
	return `${anchor.path}:${anchor.startLine}`;
}

/**
 * Parses a workspace-relative POSIX file anchor (`packages/foo/bar.ts`, `src/a.ts:42`, `src/a.ts:42-55`, `README.md:10`).
 * Rejects bare words without a slash or file extension, absolute paths, `..` traversal, and URL/evidence schemes.
 */
export function parseFileAnchor(text: string): RecordAnchor | undefined {
	const trimmed = text.trim();
	if (!trimmed || trimmed !== text || WINDOWS_DRIVE.test(trimmed)) return undefined;
	const parts = splitLineSuffix(trimmed);
	if (!parts || HAS_SCHEME.test(parts.rawPath)) return undefined;
	let rel = parts.rawPath.replace(/\\/g, "/");
	while (rel.startsWith("./")) rel = rel.slice(2);
	if (!rel || rel.startsWith("/") || rel.startsWith("~") || rel.endsWith("/") || BAD_PATH_CHARS.test(rel))
		return undefined;
	const segments = rel.split("/");
	if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) return undefined;
	if (segments.length === 1 && !FILE_WITH_EXT.test(rel)) return undefined;
	return {
		path: rel,
		...(parts.startLine !== undefined ? { startLine: parts.startLine } : {}),
		...(parts.endLine !== undefined ? { endLine: parts.endLine } : {}),
	};
}

/**
 * Resolves `raw` (relative or absolute, with optional `:start[-end]`) against `cwd`. Returns the canonical
 * workspace-relative POSIX file anchor when it resolves strictly inside `cwd` and exists as a regular file.
 */
export function normalizeWorkspaceFileAnchor(
	raw: string,
	cwd: string,
	options?: { allowDirectory?: boolean },
): string | undefined {
	const trimmed = raw.trim().replace(/\/+$/, "");
	if (!trimmed || trimmed.startsWith("archive:") || trimmed.startsWith("transcript:")) return undefined;
	if (/^https?:\/\//i.test(trimmed)) return undefined;
	const parts = splitLineSuffix(trimmed);
	if (!parts || !parts.rawPath || /[\s"'`<>?*|\0-\x1f]/.test(parts.rawPath)) return undefined;
	const rawPath = parts.rawPath;
	if (!rawPath.includes("/") && !rawPath.includes("\\") && !FILE_WITH_EXT.test(rawPath) && !options?.allowDirectory)
		return undefined;
	const resolved = path.resolve(cwd, rawPath);
	const rel = path.relative(cwd, resolved);
	if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
	try {
		const stat = fs.statSync(resolved);
		const validFile = stat.isFile();
		const validDir = Boolean(options?.allowDirectory) && parts.startLine === undefined && stat.isDirectory();
		if (!validFile && !validDir) return undefined;
	} catch {
		return undefined;
	}
	const posixRel = rel.split(path.sep).join("/");
	return formatFileAnchor({
		path: posixRel,
		...(parts.startLine !== undefined ? { startLine: parts.startLine } : {}),
		...(parts.endLine !== undefined ? { endLine: parts.endLine } : {}),
	});
}

/** Strips surrounding prose punctuation from a candidate token before file-path validation. */
function cleanCandidateToken(token: string): string {
	return token
		.replace(/^[`"'([{<]+/, "")
		.replace(/[`"')\]}>,;]+$/, "")
		.replace(/[.:]+$/, "");
}

/**
 * Extracts existing workspace-relative `path[:line[-end]]` anchors mentioned in `text`.
 * Non-existent paths and paths outside `cwd` are ignored.
 */
export function extractTextFileAnchors(text: string, cwd: string, limit = DEFAULT_MAX_ANCHORS): string[] {
	if (!text.trim() || !cwd || limit <= 0) return [];
	const out: string[] = [];
	const seenPaths = new Set<string>();
	const probed = new Set<string>();
	let probes = 0;
	for (const match of text.matchAll(/[^\s"'`()[\]{}<>,;]+/g)) {
		if (out.length >= limit || probes >= MAX_TEXT_PROBES) break;
		const cleaned = cleanCandidateToken(match[0]);
		if (!cleaned || (!cleaned.includes("/") && !cleaned.includes("\\") && !cleaned.includes("."))) continue;
		if (probed.has(cleaned)) continue;
		probed.add(cleaned);
		probes++;
		const normalized = normalizeWorkspaceFileAnchor(cleaned, cwd);
		if (!normalized) continue;
		const parsed = parseFileAnchor(normalized);
		if (!parsed || seenPaths.has(parsed.path)) continue;
		seenPaths.add(parsed.path);
		out.push(normalized);
	}
	return out;
}

/**
 * Merges explicit sources (winning first) with auto-extracted file anchors up to `limit`,
 * skipping auto-extracted anchors whose file path is already represented.
 */
export function mergeAnchors(
	explicit: readonly string[],
	extracted: readonly string[],
	limit = DEFAULT_MAX_ANCHORS,
): string[] {
	const out: string[] = [];
	const seenExact = new Set<string>();
	const seenFilePaths = new Set<string>();
	for (const anchor of explicit) {
		if (seenExact.has(anchor)) continue;
		seenExact.add(anchor);
		out.push(anchor);
		const parsed = parseFileAnchor(anchor);
		if (parsed) seenFilePaths.add(parsed.path);
	}
	for (const anchor of extracted) {
		if (out.length >= limit) break;
		if (seenExact.has(anchor)) continue;
		const parsed = parseFileAnchor(anchor);
		if (parsed && seenFilePaths.has(parsed.path)) continue;
		seenExact.add(anchor);
		if (parsed) seenFilePaths.add(parsed.path);
		out.push(anchor);
	}
	return out;
}

/**
 * Extracts normalized POSIX path tokens (full relative path and basename) from a search query or prompt.
 */
export function extractQueryPathTokens(query: string): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	const push = (token: string) => {
		const lower = token.toLowerCase();
		if (!lower || seen.has(lower)) return;
		seen.add(lower);
		out.push(lower);
	};
	for (const match of query.matchAll(/[^\s"'`()[\]{}<>,;]+/g)) {
		const cleaned = cleanCandidateToken(match[0]);
		if (!cleaned || (!cleaned.includes("/") && !cleaned.includes("\\") && !cleaned.includes("."))) continue;
		const parsed = parseFileAnchor(cleaned);
		if (!parsed) continue;
		push(parsed.path);
		const slash = parsed.path.lastIndexOf("/");
		if (slash >= 0) {
			const base = parsed.path.slice(slash + 1);
			if (base.includes(".")) push(base);
			let parent = parsed.path.slice(0, slash);
			while (parent.includes("/") && out.length < 16) {
				push(parent);
				const prev = parent.lastIndexOf("/");
				if (prev <= 0) break;
				parent = parent.slice(0, prev);
			}
		}
		if (out.length >= 16) break;
	}
	return out;
}

/** Whether any anchor in `anchors` matches one of the lowercased POSIX path tokens. */
export function anchorMatchesQueryPaths(anchors: readonly string[], pathTokens: readonly string[]): boolean {
	if (anchors.length === 0 || pathTokens.length === 0) return false;
	for (const anchor of anchors) {
		const parsed = parseFileAnchor(anchor);
		if (!parsed) continue;
		const lower = parsed.path.toLowerCase().replace(/\/+$/, "");
		for (const raw of pathTokens) {
			const token = raw.replace(/\/+$/, "");
			if (lower === token || lower.endsWith(`/${token}`)) return true;
			if (lower.includes("/") && token.startsWith(`${lower}/`)) return true;
		}
	}
	return false;
}

function classifyAnchors(
	anchors: readonly string[],
	cwd: string | undefined,
	budget: AnchorCheckBudget = newAnchorCheckBudget(),
): { live: string[]; stale: string[] } {
	const live: string[] = [];
	const stale: string[] = [];
	for (const anchor of anchors) {
		const parsed = parseFileAnchor(anchor);
		if (parsed && cwd && budget.remaining > 0) {
			budget.remaining--;
			if (!fs.existsSync(path.resolve(cwd, parsed.path))) {
				stale.push(anchor);
				continue;
			}
		}
		live.push(anchor);
	}
	return { live, stale };
}

/**
 * Formats concise inline anchor tags for search and injection lines:
 * `[anchor: path/to/file.ts:110]` and `[stale anchor: path/to/deleted.ts missing]`.
 */
export function formatAnchorTags(
	anchors: readonly string[],
	cwd: string | undefined,
	budget: AnchorCheckBudget = newAnchorCheckBudget(),
): string {
	if (anchors.length === 0) return "";
	const { live, stale } = classifyAnchors(anchors, cwd, budget);
	const parts: string[] = [];
	if (live.length > 0) parts.push(`[anchor: ${live.join(", ")}]`);
	for (const missing of stale) parts.push(`[stale anchor: ${missing} missing]`);
	return parts.join(" ");
}

/** Formats multi-line `sources:` + `[stale anchor: ... missing]` block for detail/get views. */
export function formatSourcesDetail(anchors: readonly string[], cwd?: string): string {
	if (anchors.length === 0) return "";
	if (!cwd) return `sources: ${anchors.join(", ")}`;
	const { live, stale } = classifyAnchors(anchors, cwd, newAnchorCheckBudget());
	const lines: string[] = [];
	if (live.length > 0) lines.push(`sources: ${live.join(", ")}`);
	for (const missing of stale) lines.push(`[stale anchor: ${missing} missing]`);
	return lines.join("\n");
}
