/** Listing sessions by scope, once: the Node picker, the session selector and the Rust UI's picker all list this way. */

import { type SessionInfo, type SessionListProgress, SessionManager } from "../session-manager.ts";

export type SessionListScope = "current" | "all";

/** The sessions of this folder (`current`), or every session there is (`all`, in the manager's session dir if it has one). */
export function listByScope(
	manager: Pick<SessionManager, "getCwd" | "getSessionDir" | "usesDefaultSessionDir">,
	scope: SessionListScope,
	onProgress?: SessionListProgress,
	signal?: AbortSignal,
): Promise<SessionInfo[]> {
	if (scope === "current") return SessionManager.list(manager.getCwd(), manager.getSessionDir(), onProgress, signal);
	return manager.usesDefaultSessionDir()
		? SessionManager.listAll(onProgress, signal)
		: SessionManager.listAll(manager.getSessionDir(), onProgress, signal);
}
