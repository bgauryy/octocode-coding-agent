import { SEPARATOR, truncateToWidth } from "@octocodeai/octocode-tui";
import type { Member, Traffic } from "@octocodeai/octocode-contracts/team";
import type { Theme } from "../../../theme/theme.ts";
import { ENTITY } from "../../shared/entity.ts";
import { row, type RowKind } from "./cells.ts";
import { actionBody, belowLine, type Grid, type GridRow, headLine, measureGrid } from "./grid.ts";
import { paintAgentLight } from "./light.ts";
import { type PanelEntry, panelState } from "./state.ts";
import { continuation, hasPriority, messageBlock, reasonBody, shownMessage } from "./traffic.ts";

/** Tree connectors for each entry: `├ ` with later siblings, `└ ` for the last, `│ ` beside a deeper row. */
function treePrefixes(tree: PanelEntry[]): string[] {
	const laterSibling = (index: number) => {
		const depth = tree[index].depth;
		for (const entry of tree.slice(index + 1)) if (entry.depth <= depth) return entry.depth === depth;
		return false;
	};
	/** `open[d]`: the row's ancestor at depth `d` has a later sibling, so its line continues down. */
	const open: boolean[] = [];
	return tree.map((entry, index) => {
		open.length = entry.depth;
		const more = laterSibling(index);
		const prefix = `${open.map((line) => (line ? "│ " : "  ")).join("")}${more ? "├ " : "└ "}`;
		open[entry.depth] = more;
		return prefix;
	});
}

/** This session's team row, or a stand-in before it exists (no clock, no spend). */
function selfEntry(self: Member | undefined, selfId: string, now: number): { entry: PanelEntry; known: boolean } {
	const member: Member = self ?? {
		id: selfId,
		role: "main",
		pid: 0,
		status: "idle",
		joinedAt: now,
		updatedAt: now,
		toolCalls: 0,
		input: 0,
		cacheRead: 0,
		output: 0,
		cost: 0,
		unpriced: false,
	};
	return { entry: { member, depth: 0 }, known: self !== undefined };
}

/** The grid rows of one frame: this session, its agents (`tree`, with tree connectors) and the peer sessions shown. */
export function gridRows(
	self: Member | undefined,
	selfId: string,
	tree: PanelEntry[],
	peers: Member[],
	now: number,
	theme: Theme,
	staticMarks = false,
): { root: GridRow; agents: GridRow[]; peers: GridRow[] } {
	const prefixes = treePrefixes(tree);
	const grid = (entry: PanelEntry, kind: RowKind, prefix: string, trunk: string, known = true): GridRow => ({
		...row(entry, kind, now, theme, known, staticMarks),
		prefix,
		trunk,
	});
	const own = selfEntry(self, selfId, now);
	return {
		root: grid(own.entry, "root", "", tree.length > 0 ? "│ " : "  ", own.known),
		agents: tree.map((entry, index) => grid(entry, "child", prefixes[index], continuation(prefixes[index]))),
		// A peer's action is its own business: the panel names who it is and what it works on.
		peers: peers.map((member) => ({ ...grid({ member, depth: 0 }, "peer", "", "  "), activity: "" })),
	};
}

/** One grid row per agent, tree kept: the form a short terminal shows, measured over `tree` alone. */
export function collapsedRows(tree: PanelEntry[], now: number, theme: Theme, width: number): string[] {
	const prefixes = treePrefixes(tree);
	const rows = tree.map((entry, index): GridRow => ({
		...row(entry, "child", now, theme),
		prefix: prefixes[index],
		trunk: continuation(prefixes[index]),
	}));
	const f = frame(rows, theme, width, now);
	return rows.map((r) => headLine(f.theme, r, f.grid));
}

/** What an agent's group of lines keeps at one step of the row budget. */
export interface Detail {
	/** Message bodies: every agent's, or only those whose line is worth a short terminal (`hasPriority`). */
	bodies: "all" | "priority";
	/** The `⎿ action` of working agents. */
	actions: boolean;
	/** The `⎿` reason, detail cells and message lines: every agent's, only those worth a short terminal (`hasPriority`), or none. */
	lines: "all" | "needs" | "none";
	/** False: message blocks leave too, the `⎿` reasons stay. */
	messages?: boolean;
}

/** The rows the grid measures and draws for one frame. */
export interface Frame {
	grid: Grid;
	theme: Theme;
	width: number;
	now: number;
}

export function frame(rows: readonly GridRow[], theme: Theme, width: number, now: number): Frame {
	return { grid: measureGrid(rows, width), theme, width, now };
}

/** This session's line: its grid row, with its current activity inline after its name. */
export const rootLines = (f: Frame, r: GridRow): string[] => [headLine(f.theme, r, f.grid)];

/**
 * One agent's lines: its grid row, then while `detail` keeps them the line under it (its `⎿` reason, else its `⎿` action,
 * with the detail cells at the right edge when `open`) and its message block.
 */
export function agentLines(f: Frame, r: GridRow, sent: Traffic | undefined, open: boolean, detail: Detail): string[] {
	const { entry } = r;
	const lines = [headLine(f.theme, r, f.grid)];
	const extras = detail.lines === "all" || (detail.lines === "needs" && hasPriority(entry, f.now));
	if (!extras) return lines;
	const below = reasonBody(entry, f.now, f.theme) ?? (detail.actions ? actionBody(f.theme, r) : undefined);
	// A head too narrow for the worktree word hands it to the row under it.
	const badge =
		r.detail.whereShort && !lines[0].includes(r.detail.whereShort) ? f.theme.fg("accent", r.detail.whereShort) : "";
	const body = [badge, below].filter(Boolean).join(f.theme.fg("dim", SEPARATOR)) || undefined;
	const under = belowLine(f.theme, r, f.width, body, open && detail.lines === "all");
	if (under) lines.push(under);
	const message = detail.messages === false ? undefined : shownMessage(entry, sent);
	const bodyShown = detail.bodies === "all" || hasPriority(entry, f.now);
	if (message) lines.push(...messageBlock(message, f.now, f.theme, f.width, r.trunk, bodyShown));
	return lines;
}

/** The peer sessions: a dim `peers` label and one grid row each, or one row naming them all when space is short. */
export function peerLines(f: Frame, peers: readonly GridRow[], hidden: number, oneRow: boolean): string[] {
	if (peers.length === 0) return [];
	const total = peers.length + hidden;
	if (oneRow) {
		const names = peers.map((r) => `${f.theme.fg(r.lively ? "text" : "muted", r.name)} ${r.mark}`).join(" ");
		const line = ` ${ENTITY.main} ${f.theme.fg("muted", `${total} peer${total === 1 ? "" : "s"}`)}${f.theme.fg("dim", SEPARATOR)}${names}`;
		return [truncateToWidth(line, Math.max(1, f.width), "…")];
	}
	const label = f.theme.fg("dim", `   peers${hidden > 0 ? ` +${hidden}` : ""}`);
	return [label, ...peers.map((r) => headLine(f.theme, r, f.grid))];
}

/** Each state's mark in the order the `+N more` row counts them: what waits first. */
const MORE_ORDER = ["waiting", "failed", "running", "done", "stopped", "pending"] as const;

/** `+N more · ◐ 1 ⏺ 2 ◉ 1`: the agents left out, counted by their lights (each state's own glyph in its light colour, as in the rows); in warning while one of them waits. */
export function moreLine(hidden: PanelEntry[], now: number, theme: Theme, width: number, staticMarks = false): string {
	const states = hidden.map((entry) => panelState(entry, now).state);
	const tone = (text: string) => theme.fg(states.includes("waiting") ? "warning" : "muted", text);
	const counts = MORE_ORDER.flatMap((state) => {
		const count = states.filter((shown) => shown === state).length;
		return count ? [`${paintAgentLight(theme, state, now, staticMarks)}${tone(` ${count}`)}`] : [];
	});
	const lead = tone(` +${hidden.length} more${counts.length ? SEPARATOR : ""}`);
	return truncateToWidth(`${lead}${counts.join(tone(" "))}`, Math.max(1, width), "…");
}
