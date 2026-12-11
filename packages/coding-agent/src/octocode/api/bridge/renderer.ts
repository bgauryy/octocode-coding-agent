import type { FeatureSetup } from "../../../core/features/index.ts";
import { fencedBody } from "../../shared/fence.ts";
import { formatClock } from "../../shared/format.ts";
import { EXTERNAL_MESSAGE_TYPE } from "../../shared/messages.ts";
import { contentText } from "../../shared/util.ts";
import { clip } from "../../shared/text.ts";
import { sanitizeTerminalText } from "@octocodeai/octocode-common/sanitize";
import type { ExternalFacts } from "./caller.ts";

/** The caller as a person reads it: what it claims, never presented as checked. */
function externalCallerLine(facts: Partial<ExternalFacts> | undefined): string {
	return [facts?.name, facts?.instanceId, facts?.pid === undefined ? undefined : `pid ${facts.pid}`, facts?.cwd]
		.filter(Boolean)
		.join(" · ");
}

/** `✉ external · says it is <client>`, the caller it claims, then its text: untrusted, so the client sanitizes and previews it instead of drawing Markdown. */
export function registerExternalMessageRenderer(api: FeatureSetup): void {
	api.renderers.message(EXTERNAL_MESSAGE_TYPE, (message) => {
		const details = message.details as { from?: unknown; at?: unknown; external?: Partial<ExternalFacts> } | undefined;
		const from = clip(typeof details?.from === "string" ? details.from : "API client", 60);
		// The content is the fenced message the model reads; the header says who sent it, so show only the body.
		const body = sanitizeTerminalText(fencedBody(contentText(message.content))).trim();
		const caller = clip(sanitizeTerminalText(externalCallerLine(details?.external)), 160);
		return {
			title: "✉ external",
			summary: `says it is ${from}`,
			meta: ["another process, not you", formatClock(typeof details?.at === "number" ? details.at : Date.now())],
			blocks: [
				...(caller ? [{ type: "text" as const, text: caller, tone: "muted" as const }] : []),
				...(body ? [{ type: "text" as const, text: body }] : []),
			],
		};
	});
}
