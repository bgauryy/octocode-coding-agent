import type { SessionEntry } from "./types.ts";

/**
 * A forked session that copied its parent's system messages (prompt and tool declarations) verbatim, so its requests
 * open with the parent's cached prefix, marks the end of the copy with this custom entry. The declarations up to it are
 * the parent's, not this session's: the session never restores its tools from them, and until its first compaction it
 * keeps them declared, refusing calls to the tools its own selection leaves out.
 */
const INHERITED_PROMPT_TYPE = "octocode-inherited-prompt";

/** The marker entry closing a copied parent conversation. */
export function inheritedPromptEntry(id: string, parentId: string | null, timestamp: string): SessionEntry {
	return { type: "custom", customType: INHERITED_PROMPT_TYPE, id, parentId, timestamp };
}

/**
 * Whether `branch` (root first) starts from a parent's copied prompt: `none` when it does not, `inherited` while the
 * copied declarations still lead the context, `ended` once a later compaction folded them.
 */
export function inheritedPromptState(branch: readonly SessionEntry[]): "none" | "inherited" | "ended" {
	const at = branch.findLastIndex((entry) => entry.type === "custom" && entry.customType === INHERITED_PROMPT_TYPE);
	if (at < 0) return "none";
	return branch.slice(at + 1).some((entry) => entry.type === "compaction") ? "ended" : "inherited";
}
