import { displayOf } from "@octocodeai/octocode-common/text";
import { customTypeLabel } from "../../core/messages.ts";

/**
 * Notices the host adds to the model's context on its own (a routing change, the backlog digest, peer updates, the plan
 * reminder). They are shown as one dim row naming what was added, collapsed to its first line; expanding shows the whole
 * text the model got. What the model reads does not change.
 */
export const CONTEXT_ROW_LABELS: Readonly<Record<string, string>> = {
	"octocode-routing": "routing",
	"octocode-weak-tier": "routing",
	"backlog-digest": "backlog",
	"backlog-events": "backlog",
	"octocode-plan-reminder": "plan",
};

const textOf = (content: unknown): string =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? content.map((part) => (part && typeof part === "object" && "text" in part ? String(part.text) : "")).join("\n")
			: "";

const HOST_ORIGINS = new Set(["system", "hook", "job", "timer"]);
const AFTER_COMPACTION = /^\[After compaction\]\s*/;

/** The marker the host puts on what it restores after a compaction; a person sees the row's label instead. */
export const withoutCompactionMarker = (text: string): string => text.replace(AFTER_COMPACTION, "");

export type ContextKind = { label: string; collapse: "context" | "notice" };

/**
 * Whether a custom message is context, not conversation, and how it is drawn: a type the host injects is a `context`
 * row (a preview that wraps); a notice the host wrote (its origin is the host itself) and what it restored after a
 * compaction are `notice` rows (one row). The one rule; the Rust client is sent the result.
 */
export function contextKindOf(customType: string, content: unknown): ContextKind | undefined {
	const known = CONTEXT_ROW_LABELS[customType];
	if (known) return { label: known, collapse: "context" };
	const { origin, body } = displayOf(textOf(content).trim());
	if (AFTER_COMPACTION.test(body)) return { label: "after compaction", collapse: "notice" };
	if (origin && HOST_ORIGINS.has(origin.kind)) return { label: customTypeLabel(customType), collapse: "notice" };
	return undefined;
}

/**
 * How a notice ended, from the data its producer attached: a job or task that did not succeed (`ok: false`), a child that
 * failed or stopped or is blocked. Anything without such data has no tone; words are never read.
 */
export function toneOf(details: unknown): "error" | "warning" | undefined {
	if (!details || typeof details !== "object") return undefined;
	const { ok, interrupted, status, outcome } = details as Record<string, unknown>;
	if (ok === false) return interrupted === true ? "warning" : "error";
	if (status === "failed") return "error";
	if (status === "stopped" || outcome === "blocked") return "warning";
	return undefined;
}
