import { convertToLlm } from "../../../core/messages.ts";
import { buildSessionContext } from "../../../core/session-manager/context.ts";
import { loadSessionFile } from "../../../core/session-manager/file-reader.ts";
import type { SessionEntry } from "../../../core/session-manager/types.ts";
import { type ChildSession, childSessionFile } from "../process/session.ts";
import type { RustInitialMessage } from "./rust-pool-types.ts";

/** The conversation `session`'s file already holds (none for a fresh child), as the runtime takes it. */
export function savedHistory(session: ChildSession): readonly RustInitialMessage[] {
	const file = childSessionFile(session);
	return file ? savedMessages(file) : [];
}

function savedMessages(file: string): readonly RustInitialMessage[] {
	const loaded = loadSessionFile(file);
	const entries = loaded.entries.filter((entry): entry is SessionEntry => entry.type !== "session");
	if (entries.length === 0) return [];
	// The projection holds summary and shell roles a model never sees as such; convertToLlm turns them into the user
	// turns TypeScript would send, so the runtime only receives roles it can put on the wire.
	const context = buildSessionContext(entries, loaded.leafId, loaded.byId).messages;
	return convertToLlm(context) as unknown as readonly RustInitialMessage[];
}
