import { GLYPH, padToWidth, SEPARATOR, truncateToWidth, visibleWidth } from "@octocodeai/octocode-tui";
import type { Theme } from "../../../theme/theme.ts";
import { ENTITY } from "../../shared/entity.ts";
import { GENERAL_PROFILE } from "../../shared/general-profile.ts";
import { paintGoal, type Row, widest } from "./cells.ts";
import { BELOW, fitName } from "./compact.ts";

/** A visible agent type is cut to this many cells on the head row. */
const ROLE_MAX = 12;
/** The goal keeps this many cells before the stats give up their right-most cell (the cost first). */
const GOAL_MIN = 12;
/** A single agent's model, cache, tool and lock cells join its action row from this width on. */
const WIDE_WIDTH = 120;
/** The action text keeps at most this many cells before the right-hand cells of its row take room. */
const ACTION_KEEP = 40;
/** The blank cells before the right-aligned cells of a detail line. */
const GAP = 2;
/** The head keeps at least the connector, light and a name fragment when usage needs the rest. */
const IDENTITY_MIN = 8;

/** A row of the grid: its cells, its tree connector (`├ `, empty for the root and peers) and the tree line below it. */
export interface GridRow extends Row {
	prefix: string;
	/** What the tree draws beside the lines under this row: `│ ` while a later sibling follows, else blank. */
	trunk: string;
}

/** The columns' widths, shared by every row drawn in one frame. */
export interface Grid {
	width: number;
	who: number;
	/** The name column's width (the agents' names, padded to line the roles up). */
	name: number;
	/** The role column's width; 0 when no agent shows one. */
	role: number;
	goalStart: number;
	goal: number;
	/** How many of the stats cells (time, tokens, cost) the rows keep, so the goal keeps `GOAL_MIN` cells where it can. */
	keep: number;
}

const entity = (r: Row) => r.kind !== "child";
/**
 * The visible agent type; a runner keeps `?` because its own process, not its reported model, owns the effort. The default
 * profile shows no tag unless it carries an effort, since every untyped child has it.
 */
const roleText = (r: Row) => {
	if (r.kind !== "child" || !r.role || r.role === r.entry.member.id) return "";
	const effort = r.detail.model && r.effort !== "?" ? "" : r.effort;
	if (r.role === GENERAL_PROFILE && !effort) return "";
	return [fitName(r.role, ROLE_MAX), effort].filter(Boolean).join(":");
};
const childName = (r: Row) => (entity(r) ? 0 : visibleWidth(r.name));
/** The status and name cell as plain text: the roles line up in a column after the names. */
const whoText = (r: GridRow, nameWidth: number, roleWidth: number) => {
	if (entity(r)) return `${ENTITY.main} ${r.name} ${GLYPH.done}`;
	return `${r.prefix}${GLYPH.done} ${" ".repeat(nameWidth)}${roleWidth ? `  ${" ".repeat(roleWidth)}` : ""}`;
};
/** What closes the goal cell and is never cut: messages waiting for an answer, and the worktree word. */
const tailText = (r: Row) => [r.pending, r.detail.whereShort].filter(Boolean).join(" ");
const goalText = (r: Row) => [r.goal, tailText(r)].filter(Boolean).join(" ");
/** The head row's stats, longest first: time (`idle` for an idle agent), tokens, cost. Each shorter form drops the right-most. */
const statCells = (r: Row): string[] =>
	r.kind === "root" ? [] : [r.idle ? "idle" : r.elapsed, r.tokens, r.cost].filter(Boolean);
const statsText = (r: Row, keep = Number.POSITIVE_INFINITY) => statCells(r).slice(0, keep).join(SEPARATOR);
const separatorWidth = visibleWidth(SEPARATOR);

/**
 * Measures the columns over `rows` (every row drawn in the frame, so they line up): the status, name and role, then the
 * goal, with the stats reserved at the right edge. The goal alone gives way as the terminal narrows.
 */
export function measureGrid(rows: readonly GridRow[], width: number): Grid {
	const name = Math.max(0, ...rows.map(childName));
	const role = widest(rows.map(roleText));
	const who = widest(rows.map((r) => whoText(r, name, role)));
	const goalStart = 1 + who + separatorWidth;
	const cells = Math.max(0, ...rows.map((r) => statCells(r).length));
	const roomFor = (keep: number) => {
		const stats = widest(rows.map((r) => statsText(r, keep)));
		return Math.max(0, width - goalStart - (stats > 0 ? stats + GAP : 0));
	};
	let keep = cells;
	while (keep > Math.min(cells, 2) && roomFor(keep) < Math.min(GOAL_MIN, widest(rows.map(goalText)))) keep--;
	const goal = Math.min(widest(rows.map(goalText)), roomFor(keep));
	return { width, who, name, role, goalStart, goal, keep };
}

/** `├ ○ name  role` or `🦑 name ○`, painted; the name and role pad to the grid's columns. */
function paintWho(theme: Theme, r: GridRow, grid: Grid): string {
	const name = theme.fg(r.lively || r.kind === "root" ? "text" : "muted", r.name);
	if (entity(r)) return `${ENTITY.main} ${name} ${r.mark}`;
	const role = roleText(r);
	const cell = padToWidth(role ? theme.fg("muted", role) : "", grid.role);
	return `${theme.fg("dim", r.prefix)}${r.mark} ${padToWidth(name, grid.name)}${grid.role ? `  ${cell}` : ""}`;
}

/** The goal cell: the goal cut to leave room for its tail (`✉ N` in warning, the worktree word), which is never cut. */
function paintGoalCell(theme: Theme, r: Row, cells: number): string {
	const tail = [
		r.pending && theme.fg("warning", r.pending),
		r.detail.whereShort && theme.fg("accent", r.detail.whereShort),
	]
		.filter(Boolean)
		.join(" ");
	const tailWidth = visibleWidth(tailText(r));
	const room = cells - tailWidth - (tailWidth ? 1 : 0);
	const goal = r.goal && room > 0 ? fitName(r.goal, room) : "";
	return [goal && paintGoal(theme, goal, r.lively ? "text" : "muted"), tail].filter(Boolean).join(" ");
}

/** The stats at the right edge; identity and the goal stay left, with a real gap between them. */
function withStats(theme: Theme, r: GridRow, left: string, width: number, keepCells: number): string {
	const cells = statCells(r).slice(0, keepCells);
	const align = (shown: string[]): string | undefined => {
		const plain = shown.join(SEPARATOR);
		if (!plain || visibleWidth(plain) + GAP + IDENTITY_MIN > width) return undefined;
		const painted = shown.map((cell) => theme.fg("dim", cell)).join(theme.fg("dim", SEPARATOR));
		const leftWidth = width - visibleWidth(plain) - GAP;
		return `${padToWidth(truncateToWidth(left, leftWidth, "…"), leftWidth)}${" ".repeat(GAP)}${painted}`;
	};
	// Stats give way after the goal, right-most first (cost, tokens), with at least the mark/name left at extreme widths.
	for (let keep = cells.length; keep > 0; keep--) {
		const line = align(cells.slice(0, keep));
		if (line) return line;
	}
	return truncateToWidth(left, Math.max(1, width), "…");
}

/**
 * One agent's grid row: `tree light name  role · goal` on the left and `elapsed · tokens · cost` on the right. Its action
 * is the row below (`belowLine`), so a changing thought cannot push or join the goal and stats cells.
 */
export function headLine(theme: Theme, r: GridRow, grid: Grid): string {
	// Only agents' cells line up in columns; this session's and peers' rows put the goal right after the name.
	const who = entity(r) ? paintWho(theme, r, grid) : padToWidth(paintWho(theme, r, grid), grid.who);
	// This session's and peers' goal cells take the room left on their own row; agents' share the grid's column.
	const own =
		grid.width -
		1 -
		visibleWidth(who) -
		separatorWidth -
		(statsText(r, grid.keep) ? visibleWidth(statsText(r, grid.keep)) + GAP : 0);
	const goal = paintGoalCell(theme, r, entity(r) ? Math.max(0, own) : grid.goal);
	const separator = theme.fg("dim", SEPARATOR);
	// A row with nothing after its name ends there, without a dangling separator.
	const left = goal ? ` ${who}${separator}${goal}` : ` ${who}`.trimEnd();
	return withStats(theme, r, left, grid.width, grid.keep);
}

/** The painted `⎿ action` of a working agent, thinking in the transcript's thinking style; undefined without an action. */
export function actionBody(theme: Theme, r: Row): string | undefined {
	if (!r.activity) return undefined;
	const text = `${BELOW} ${r.activity}`;
	return /^Thinking\b/i.test(r.activity) ? theme.italic(theme.fg("thinkingText", text)) : theme.fg("dim", text);
}

/**
 * An agent's detail cells for the right edge of a row `room` cells wide: model, cached share, tool calls, worktree and
 * locks (cost is in the stats). While too wide the branch leaves the worktree badge, then tool calls, the worktree and
 * cached share leave. Empty when none fits.
 */
function detailCells(theme: Theme, r: GridRow, room: number): string {
	const { model, tools, where, whereShort, locks } = r.detail;
	const cells = { model, cached: r.cached, tools, where, locks };
	const color = { model: "muted", cached: "dim", tools: "dim", where: "accent", locks: "dim" } as const;
	type Cell = keyof typeof cells;
	const keys = () => (Object.keys(cells) as Cell[]).filter((key) => cells[key]);
	const plain = () =>
		keys()
			.map((key) => cells[key])
			.join(SEPARATOR);
	const giveWay = [
		() => (cells.where = whereShort),
		() => (cells.tools = ""),
		() => (cells.where = ""),
		() => (cells.cached = ""),
	];
	for (const step of giveWay) {
		if (visibleWidth(plain()) <= room) break;
		step();
	}
	if (visibleWidth(plain()) > room) return "";
	return keys()
		.map((key) => theme.fg(color[key], cells[key]))
		.join(theme.fg("dim", SEPARATOR));
}

/**
 * The line under an agent's row, `body` (its `⎿` action or reason) under the name with the tree rail kept. An `open`
 * agent on a wide terminal adds its detail cells at the right edge, as far as they fit. Undefined with neither.
 */
export function belowLine(
	theme: Theme,
	r: GridRow,
	width: number,
	body: string | undefined,
	open: boolean,
): string | undefined {
	const lead = ` ${theme.fg("dim", r.trunk)}  `;
	const leadWidth = visibleWidth(lead);
	const keep = Math.min(visibleWidth(body ?? ""), ACTION_KEEP);
	const right = open && width >= WIDE_WIDTH ? detailCells(theme, r, width - leadWidth - keep - GAP) : "";
	if (!body && !right) return undefined;
	if (!right) return truncateToWidth(`${lead}${body}`, Math.max(1, width), "…");
	const leftWidth = width - visibleWidth(right) - GAP;
	return `${padToWidth(truncateToWidth(`${lead}${body ?? ""}`, leftWidth, "…"), leftWidth)}${" ".repeat(GAP)}${right}`;
}

/** The detail cells alone, right-aligned under the name: `belowLine` without an action. */
export function detailLine(theme: Theme, r: GridRow, width: number): string | undefined {
	const lead = ` ${theme.fg("dim", r.trunk)}  `;
	const right = detailCells(theme, r, width - visibleWidth(lead) - GAP);
	return right ? `${padToWidth(lead, width - visibleWidth(right))}${right}` : undefined;
}
