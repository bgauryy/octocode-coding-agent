import type { SessionManager } from "../session-manager.ts";
import { ancestors, newestFirst } from "../session-manager/ancestors.ts";
import type { PromptSize } from "./decision.ts";

export type WarmerSession = Pick<SessionManager, "captureUsageWriter" | "getSessionId" | "getBranch"> &
	Partial<Pick<SessionManager, "getLeafEntry" | "getEntry">>;

/** Walk only the suffix after the latest reply. Branch-only hosts provide their own snapshot. */
function lastReply(session: WarmerSession) {
	const entries =
		session.getLeafEntry && session.getEntry
			? ancestors(session.getLeafEntry(), session.getEntry.bind(session))
			: newestFirst(session.getBranch());
	for (const entry of entries) {
		if (entry.type === "message" && entry.message.role === "assistant") return entry.message;
	}
	return undefined;
}

/** Only a completed reply starts an idle gap. Failed and aborted runs do not contribute. */
export function finishedReplyAt(session: WarmerSession): number | undefined {
	const reply = lastReply(session);
	return reply?.stopReason === "stop" ? reply.timestamp : undefined;
}

/** Reported reusable prefix and uncached tail of the latest real request. */
export function lastPromptTokens(session: WarmerSession): PromptSize {
	const usage = lastReply(session)?.usage;
	return usage ? { cached: usage.cacheRead + usage.cacheWrite, input: usage.input } : { cached: 0, input: 0 };
}
