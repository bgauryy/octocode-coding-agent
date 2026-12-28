import { formatAnchor, parseAnchor } from "@octocodeai/octocode-contracts/evidence";
import { memorySources } from "../../../../db/src/api.ts";
import { formatFileAnchor, formatSourcesDetail, normalizeWorkspaceFileAnchor, parseFileAnchor } from "./anchors.ts";
import { MemoryError } from "./errors.ts";

/** The source anchors a note links to (`memory_sources`): validated on the way in, and again on the way out. */
export const { MAX_MEMORY_SOURCES } = memorySources;

/**
 * The canonical text forms of `anchors`, duplicates removed. Accepts evidence anchors (`archive:…`, `transcript:…`)
 * and validated workspace-relative `path[:line[-end]]` anchors. Refuses a malformed anchor or more than
 * `MAX_MEMORY_SOURCES`, so a save never links to something that cannot be opened.
 */
export function canonicalSources(anchors: readonly string[], cwd?: string): string[] {
	const out = new Set<string>();
	for (const text of anchors) {
		const anchor = parseAnchor(text);
		if (anchor) {
			out.add(formatAnchor(anchor));
			continue;
		}
		const fileAnchor = cwd
			? normalizeWorkspaceFileAnchor(text, cwd, { allowDirectory: true })
			: (() => {
					const parsed = parseFileAnchor(text);
					return parsed ? formatFileAnchor(parsed) : undefined;
				})();
		if (fileAnchor) {
			out.add(fileAnchor);
			continue;
		}
		throw new MemoryError(
			`sources: "${text.slice(0, 80)}" is not a source anchor (archive:<session>/<segment>/<entry>, transcript:<session>/<entry>, or workspace path[:line]).`,
		);
	}
	if (out.size > MAX_MEMORY_SOURCES)
		throw new MemoryError(`sources: at most ${MAX_MEMORY_SOURCES} anchors per note (got ${out.size}).`);
	return [...out];
}

/** The stored anchors that still parse; a row no longer valid is left out rather than shown as a link. */
export const readableSources = (stored: readonly string[]): string[] =>
	stored.filter((text) => parseAnchor(text) !== undefined || parseFileAnchor(text) !== undefined);

/** The `sources:` block of a note's full view; "" when it has none. Flags missing workspace files when `cwd` is given. */
export function sourcesLine(anchors: readonly string[], cwd?: string): string {
	return formatSourcesDetail(anchors, cwd);
}
