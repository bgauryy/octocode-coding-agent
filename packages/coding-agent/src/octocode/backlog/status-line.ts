import { cutText } from "@octocodeai/octocode-common/text";
import { isRecord } from "@octocodeai/octocode-contracts/guards";
import type { BacklogChange } from "../shared/backlog-change.ts";

/**
 * The session entry (`api.session.appendEntry`, never sent to the model, never a turn) that carries one backlog state
 * change as a line in the transcript and the web. The web shows it through `entryActivity`, which names this type.
 */
export const BACKLOG_LINE_TYPE = "octocode-backlog-line";

const TITLE_MAX = 60;
const UUID_RE = /^([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_PREFIX_RE = /^([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-/i;
const MAIN_ACTOR_RE = /^octocode-agent-main-([0-9a-f]{8})/i;

/**
 * Formats an audit actor id for display: resolves via `resolveActor` when available,
 * shortens raw or truncated session UUIDs and `octocode-agent-main-<hex>` ids to `#xxxxxxxx`,
 * and leaves friendly names (`peer`, `user`, handles) unchanged.
 */
export function formatActor(
	by: string | undefined,
	resolveActor?: (id: string) => string | undefined,
): string | undefined {
	if (!by) return undefined;
	const resolved = resolveActor?.(by)?.trim();
	if (resolved) return resolved;
	const uuid = UUID_RE.exec(by) ?? UUID_PREFIX_RE.exec(by);
	if (uuid) return `#${uuid[1].toLowerCase()}`;
	const main = MAIN_ACTOR_RE.exec(by);
	if (main) return `#${main[1].toLowerCase()}`;
	return by;
}

/** `text` within `max` characters, cut after a whole word with an ellipsis. */
function cutTitle(text: string, max: number): string {
	if (text.length <= max) return text;
	const head = cutText(text, max - 1, { chars: true });
	// The cut fell on a word edge when the next character is a space; otherwise drop the word it split.
	const whole = text[head.length] === " " ? head : head.slice(0, Math.max(head.lastIndexOf(" "), 0));
	return `${(whole || head).trimEnd()}…`;
}

/** What moved the item, in a few words; undefined for a change that is not a state change (notes, steps, paths, new items). */
function movement(change: BacklogChange): string | undefined {
	switch (change.kind) {
		case "claimed":
			return "claimed";
		case "released":
			return `released${change.state ? ` (now ${change.state})` : ""}`;
		case "done":
			return "done";
		case "closed":
			return "closed";
		case "reopened":
			return `reopened${change.state ? ` (now ${change.state})` : ""}`;
		case "edited":
			return change.state && change.beforeState && change.state !== change.beforeState
				? `${change.beforeState} → ${change.state}`
				: undefined;
		default:
			return undefined;
	}
}

/** Who wrote it, when it was not this session: the web board, `/backlog`, or another agent. */
const writer = (
	change: BacklogChange,
	own: boolean,
	resolveActor?: (id: string) => string | undefined,
): string | undefined =>
	own
		? undefined
		: change.surface === "web"
			? "web board"
			: change.surface === "command"
				? "/backlog"
				: formatActor(change.by, resolveActor);

/** `Backlog B12 done · Title · web board`, or undefined for a change that moves no state. */
export function statusLine(
	change: BacklogChange,
	own: boolean,
	resolveActor?: (id: string) => string | undefined,
): string | undefined {
	const moved = movement(change);
	if (!moved) return undefined;
	const title = change.title ? cutTitle(change.title.replace(/\s+/g, " ").trim(), TITLE_MAX) : undefined;
	return [`Backlog ${change.ref} ${moved}`, title, writer(change, own, resolveActor)].filter(Boolean).join(" · ");
}

/** The line of a `BACKLOG_LINE_TYPE` entry; entries from elsewhere or damaged ones yield none. */
export function lineText(data: unknown): string | undefined {
	return isRecord(data) && typeof data.text === "string" && data.text.trim() ? data.text : undefined;
}
