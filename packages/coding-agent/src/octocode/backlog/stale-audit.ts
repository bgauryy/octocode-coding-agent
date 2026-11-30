import { clipText } from "@octocodeai/octocode-common/clip";
import { visibleControls } from "@octocodeai/octocode-common/sanitize";
import type { BacklogAudit } from "@octocodeai/octocode-contracts/snapshot";
import type { Backlog } from "./context.ts";
import type { Item } from "./item.ts";

/** Entries a stale-version refusal lists, and the width of each. */
const SHOWN = 8;
const WIDTH = 200;
/** Fields whose before → after is worth the room; others are named only. */
const VALUED = new Set(["state", "goal", "assignee"]);
const IGNORED = new Set(["updated_at", "version", "started_at", "done_at"]);

const brief = (value: unknown, width: number) =>
	clipText(visibleControls(typeof value === "string" ? value : JSON.stringify(value ?? "none")), width);

type Row = { at: number; text: string };

/**
 * The refusal of a write that named `version` of an item now at `current`: what changed since, so the caller can retry
 * without a `get`; without a version (a conflict the caller did not pin) only where to read it.
 */
export function staleConflict(backlog: Backlog, current: Item, version: number | undefined): string {
	const audit = version === undefined ? "" : staleAudit(backlog, current, version);
	const head = `${current.ref} changed elsewhere (now version ${current.version})`;
	return audit ? `${head}.${audit}` : `${head}: get it, then retry.`;
}

function changeRow(event: BacklogAudit): Row | undefined {
	const before = event.before as Record<string, unknown> | null;
	const after = event.after as Record<string, unknown> | null;
	if (event.entity !== "backlog" || !after) return undefined;
	const fields = Object.keys(after).filter((key) => !IGNORED.has(key) && before?.[key] !== after[key]);
	if (!fields.length) return undefined;
	const text = fields
		.map((key) => (VALUED.has(key) ? `${key} ${brief(before?.[key], 50)} → ${brief(after[key], 90)}` : key))
		.join("; ");
	return { at: event.at, text: `${visibleControls(event.actor.id)}: ${text}` };
}

/**
 * What a stale-version refusal appends: the item's current state, assignee and version, then the changes after the
 * caller's version (audit rows of the item whose version is newer, and the newest notes for the versions they leave
 * unexplained, QA verdicts included), the newest few, so the caller can retry without a `get`.
 */
function staleAudit(backlog: Backlog, current: Item, version: number): string {
	const { store } = backlog;
	const events = store.audit(current.ref, 100).filter((event) => {
		const stamp = (event.after as { version?: unknown } | null)?.version;
		return typeof stamp === "number" && stamp > version;
	});
	const rows: Row[] = events.flatMap((event) => changeRow(event) ?? []);
	// Notes carry no version: each version a field change did not account for is taken to be one of the newest notes.
	const unexplained = Math.min(SHOWN, current.version - version - events.length);
	if (unexplained > 0) {
		for (const note of store.notes(current, unexplained, 0, "note")) {
			const first = note.text.split("\n").find((line) => line.trim()) ?? "";
			rows.push({ at: note.at, text: `${visibleControls(note.author)}: note ${brief(first, WIDTH)}` });
		}
	}
	rows.sort((a, b) => a.at - b.at);
	const shown = rows.slice(-SHOWN);
	const head = `Now ${current.state}${current.assignee ? `, ${visibleControls(current.assignee)}` : ""}, version ${current.version}.`;
	const lines = shown.map((row) => `- ${new Date(row.at).toISOString()} ${clipText(row.text, WIDTH)}`);
	const omitted = rows.length - shown.length;
	return `\n${head}${lines.length ? ` Since version ${version}${omitted ? ` (latest ${shown.length} of ${rows.length})` : ""}:\n${lines.join("\n")}` : ""}\nRetry with version ${current.version}.`;
}
