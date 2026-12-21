import type { Endpoint, FeedEntry, TrafficState } from "@octocodeai/octocode-contracts/team";
import type { PageRow } from "../../shared/page.ts";
import { formatClock } from "../../shared/format.ts";
import { endpointMarks, endpointName } from "../endpoint.ts";

/** The row's state word colour. */
const STATE_TONE: Record<TrafficState, NonNullable<PageRow["tone"]>> = {
	queued: "muted",
	delivered: "muted",
	"awaiting reply": "warning",
	answered: "success",
	"dead-lettered": "error",
};

/** Marks for `endpoint`, omitting `worktree` and/or `branch` when redundant in the route. */
function filteredMarks(endpoint: Endpoint, omitWorktree: boolean, omitBranch: boolean): string[] {
	return endpointMarks({
		...endpoint,
		...(omitWorktree ? { worktree: undefined } : {}),
		...(omitBranch ? { branch: undefined } : {}),
	});
}

/** `ink(main) [worktree fix, tmux %2]`: the name, then non-redundant location marks when known. */
function endpointText(endpoint: Endpoint, omitWorktree = false, omitBranch = false): string {
	const marks = filteredMarks(endpoint, omitWorktree, omitBranch);
	return marks.length ? `${endpointName(endpoint)} [${marks.join(", ")}]` : endpointName(endpoint);
}

/** Today's messages show the clock, older ones the date before it. */
function feedTime(at: number, now = Date.now()): string {
	const day = (value: number) => new Date(value).toDateString();
	return day(at) === day(now) ? formatClock(at) : `${new Date(at).toISOString().slice(5, 10)} ${formatClock(at)}`;
}

/** What the message is: a reply (to which), a request (it asked for an answer), a notice (its type) or plain information. */
export function feedKind(entry: FeedEntry): string {
	if (entry.internal) return entry.label ?? "notice";
	if (entry.replyTo !== undefined) return `reply to #${entry.replyTo}`;
	return entry.replyRequired ? "request" : "FYI";
}

/** `sender(role) [marks] → recipient(role) [marks]`, omitting redundant worktree/branch marks. */
function routeText(entry: FeedEntry): string {
	const all = [entry.from, ...entry.to];
	const sharedMain =
		all.length > 1 && all.every((ep) => ep.worktree === "main") && all.every((ep) => ep.branch === entry.from.branch);
	const fromText = endpointText(entry.from, sharedMain, sharedMain);
	const toText =
		entry.to
			.map((recipient) =>
				endpointText(
					recipient,
					sharedMain || (recipient.worktree !== undefined && recipient.worktree === entry.from.worktree),
					sharedMain || (recipient.branch !== undefined && recipient.branch === entry.from.branch),
				),
			)
			.join(", ") || "nobody";
	return `${fromText} → ${toText}`;
}

/** `sender(role) [marks] → recipient(role) [marks] · #N · kind · time`; a notice has no number. */
export function feedHeader(entry: FeedEntry, now?: number): string {
	const route = routeText(entry);
	const number = entry.id === undefined ? [] : [`#${entry.id}`];
	return [route, ...number, feedKind(entry), feedTime(entry.at, now)].join(" · ");
}

/** The page row of one entry: its number (or `notice`) as the name, the route, kind and time as the detail, its state at the edge. */
export function feedRow(entry: FeedEntry, keys: Readonly<Record<string, string>>, now?: number): PageRow {
	return {
		id: entry.key,
		name: entry.id === undefined ? "notice" : `#${entry.id}`,
		detail: [routeText(entry), feedKind(entry), feedTime(entry.at, now)].join(" · "),
		...(entry.state ? { badge: entry.state, tone: STATE_TONE[entry.state] } : { badge: "internal", tone: "muted" }),
		keys,
	};
}
