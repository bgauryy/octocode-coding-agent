/**
 * The file tool's edit engine, run in Rust (`octocode-core-tools` `edit_engine.rs`, through the addon): where each
 * oldText sits (exact, quote-only, or after normalization), the refusals and their hints, the new text, and the
 * write-back into the file's own line endings. The display diff stays here (`edit-diff/display.ts`).
 */
import { requireRustCoreNapi } from "../rust-core/napi-bridge.ts";

export { generateDiffString, generateUnifiedPatch } from "./edit-diff/display.ts";

export function normalizeToLF(text: string): string {
	return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

export interface Edit {
	oldText: string;
	newText: string;
	replaceAll?: boolean;
}

/** One matched span of the LF-normalized content and its replacement, in UTF-16 offsets. */
export interface TextReplacement {
	editIndex?: number;
	matchIndex: number;
	matchLength: number;
	newText: string;
}

export interface AppliedEditsResult {
	baseContent: string;
	newContent: string;
	/**
	 * What turns `baseContent` into `newContent`, at offsets of `baseContent`: `applyReplacementsToOriginal` writes them
	 * into the file's own text, keeping the line endings of the lines they leave alone.
	 */
	replacements: TextReplacement[];
}

/** All non-overlapping matches in LF-normalized text; exact spelling wins over quote-only fallback. */
export function findAllEditOccurrences(content: string, oldText: string): number[] {
	return requireRustCoreNapi().fileFindAllOccurrences(content, oldText);
}

/**
 * Apply one or more replacements to LF-normalized content, all matched against the same content. An oldText not found
 * verbatim is matched after normalization (quotes, dashes, spaces, Unicode compatibility forms, trailing whitespace)
 * and mapped back to the original span; all-occurrence edits take exact or quote-only matches. Throws the refusal.
 */
export function applyEditsToNormalizedContent(
	normalizedContent: string,
	edits: Edit[],
	path: string,
): AppliedEditsResult {
	const applied = requireRustCoreNapi().fileApplyEdits(
		normalizedContent,
		edits.map(({ oldText, newText, replaceAll }) => ({ oldText, newText, ...(replaceAll ? { replaceAll } : {}) })),
		path,
	);
	if (applied.error != null || applied.newContent == null || applied.replacements == null)
		throw new Error(applied.error ?? `The edit engine returned no result for ${path}.`);
	return { baseContent: normalizedContent, newContent: applied.newContent, replacements: applied.replacements };
}

/**
 * Apply replacements matched in `normalizeToLF(originalContent)` to `originalContent` itself: text outside them keeps
 * its bytes and line endings; line breaks in new text take the ending of the line where the replaced range starts.
 */
export function applyReplacementsToOriginal(originalContent: string, replacements: readonly TextReplacement[]): string {
	return requireRustCoreNapi().fileApplyToOriginal(
		originalContent,
		replacements.map(({ editIndex, matchIndex, matchLength, newText }) => ({
			editIndex: editIndex ?? 0,
			matchIndex,
			matchLength,
			newText,
		})),
	);
}
