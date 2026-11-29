import { isRecord } from "@octocodeai/octocode-contracts/guards";
import { CONTEXT_NOTICE_TYPE, RUNNING_WORK_TYPE } from "@octocodeai/octocode-contracts";
import type { ContextEditEntry, FileEntry, SessionEntry } from "./types.ts";

/**
 * The one-shot upgrade of a session file's entries to the forms the readers expect. A session is user data that outlives
 * the build that wrote it, so an older form is rewritten once, when the file is opened (`upgrade-file.ts`), instead of
 * being read by every reader forever. Each upgrade is pure and idempotent: it recognizes only the old form, keeps every
 * other field, and leaves an entry that already has the new form as the same object.
 */

/** The replacement a context edit stores for a target of `role`: assistant and tool-result content is blocks, so a string becomes one text block. */
export function canonicalReplacement(
	role: string,
	replacement: ContextEditEntry["replacement"],
): ContextEditEntry["replacement"] {
	return replacement !== null &&
		(role === "assistant" || role === "toolResult") &&
		typeof replacement.content === "string"
		? { content: [{ type: "text" as const, text: replacement.content }] }
		: replacement;
}

const NOTICE_TYPES: ReadonlySet<string> = new Set([CONTEXT_NOTICE_TYPE, RUNNING_WORK_TYPE]);

const isNoticeWithoutProvenance = (entry: SessionEntry): boolean =>
	entry.type === "custom_message" &&
	NOTICE_TYPES.has(entry.customType) &&
	(entry.details === undefined || (isRecord(entry.details) && entry.details.compactionId === undefined));

const isStringEdit = (entry: SessionEntry): entry is ContextEditEntry =>
	entry.type === "context_edit" && entry.replacement !== null && typeof entry.replacement?.content === "string";

/**
 * The entries upgraded, or undefined when none needs it (the common case: one cheap scan).
 *
 * - A generated state notice without `details.compactionId` gets the id of the latest compaction on its branch, or null
 *   when none came before it, as the writers record it, so the next compaction prunes it like any other stale notice.
 * - A context edit that replaces assistant or tool-result content with a string stores it as a text block.
 */
export function upgradeSessionEntries(entries: readonly FileEntry[]): FileEntry[] | undefined {
	if (!entries.some((entry) => entry.type !== "session" && (isNoticeWithoutProvenance(entry) || isStringEdit(entry))))
		return undefined;
	const byId = new Map<string, SessionEntry>();
	const compactionOf = new Map<string, string | null>();
	let changed = false;
	const upgraded = entries.map((entry): FileEntry => {
		if (entry.type === "session") return entry;
		byId.set(entry.id, entry);
		const parent = entry.parentId === null ? null : (compactionOf.get(entry.parentId) ?? null);
		compactionOf.set(entry.id, entry.type === "compaction" ? entry.id : parent);
		if (isNoticeWithoutProvenance(entry) && entry.type === "custom_message") {
			changed = true;
			return { ...entry, details: { ...(isRecord(entry.details) ? entry.details : {}), compactionId: parent } };
		}
		if (isStringEdit(entry)) {
			const target = byId.get(entry.targetId);
			const role = target?.type === "message" ? target.message.role : undefined;
			const replacement = role ? canonicalReplacement(role, entry.replacement) : entry.replacement;
			if (replacement === entry.replacement) return entry;
			changed = true;
			return { ...entry, replacement };
		}
		return entry;
	});
	return changed ? upgraded : undefined;
}
