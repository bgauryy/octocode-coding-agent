import { GLYPH, padToWidth, SEPARATOR, truncateToWidth, visibleWidth } from "@octocodeai/octocode-tui";
import type { Theme } from "../../../theme/theme.ts";
import { ENTITY } from "../../shared/entity.ts";
import { GENERAL_PROFILE } from "../../shared/general-profile.ts";
import { paintGoal, type Row, widest } from "./cells.ts";
import { fitName } from "./compact.ts";

/** A visible agent type is cut to this many cells on the head row. */
const ROLE_MAX = 12;
/** An action below its row starts under the goal column when it keeps this many cells there, else under the name. */
const UNDER_GOAL_MIN = 40;
/** Narrower than this, each agent takes a head line and its goal on the next (the narrow form). */
export const GRID_MIN_WIDTH = 60;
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
	goalStart: number;
	goal: number;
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
	return `[${[fitName(r.role, ROLE_MAX), effort].filter(Boolean).join(":")}]`;
};
const whoText = (r: GridRow) => {
	if (entity(r)) return `${ENTITY.main} ${r.name} ${GLYPH.done}`;
	const role = roleText(r);
	return `${r.prefix}${GLYPH.done} ${r.name}${role ? ` ${role}` : ""}`;
};
/** What closes the goal cell and is never cut: messages waiting for an answer, and the worktree word. */
const tailText = (r: Row) => [r.pending, r.detail.whereShort].filter(Boolean).join(" ");
const goalText = (r: Row) => [r.goal, tailText(r)].filter(Boolean).join(" ");
/** The head row's stable facts: how long the agent ran and how many new prompt/output tokens it used. */
const statsText = (r: Row) => (r.kind === "root" ? "" : [r.elapsed, r.tokens].filter(Boolean).join(SEPARATOR));
const separatorWidth = visibleWidth(SEPARATOR);

/**
 * Measures the columns over `rows` (every row drawn in the frame, so they line up): the status and name, then the goal,
 * with elapsed time and tokens reserved at the right edge. The goal alone gives way as the terminal narrows.
 */
export function measureGrid(rows: readonly GridRow[], width: number): Grid {
	const who = widest(rows.map(whoText));
	const goalStart = 1 + who + separatorWidth;
	const stats = widest(rows.map(statsText));
	const reserve = stats > 0 ? stats + GAP : 0;
	const room = Math.max(0, width - goalStart - reserve);
	const goal = Math.min(widest(rows.map(goalText)), room);
	return { width, who, goalStart, goal };
}

/** `├ ○ name` or `🦑 name ○`, painted. */
function paintWho(theme: Theme, r: GridRow): string {
	const name = theme.fg(r.lively || r.kind === "root" ? "text" : "muted", r.name);
	const role = roleText(r);
	const paintedRole = role ? ` ${theme.fg("muted", role)}` : "";
	return entity(r) ? `${ENTITY.main} ${name} ${r.mark}` : `${theme.fg("dim", r.prefix)}${r.mark} ${name}${paintedRole}`;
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

/** Elapsed time and tokens at the right edge; identity and the goal stay left, with a real gap between them. */
function withStats(theme: Theme, r: GridRow, left: string, width: number): string {
	const stats = statsText(r);
	if (!stats) return truncateToWidth(left, Math.max(1, width), "…");
	const align = (plain: string, painted: string): string | undefined => {
		if (visibleWidth(plain) + GAP + IDENTITY_MIN > width) return undefined;
		const leftWidth = width - visibleWidth(plain) - GAP;
		return `${padToWidth(truncateToWidth(left, leftWidth, "…"), leftWidth)}${" ".repeat(GAP)}${painted}`;
	};
	const painted = [r.elapsed, r.tokens]
		.filter(Boolean)
		.map((cell) => theme.fg("dim", cell))
		.join(theme.fg("dim", SEPARATOR));
	// Usage gives way before identity: first tokens, then the clock, with at least the mark/name left at extreme widths.
	return (
		align(stats, painted) ??
		(r.elapsed ? align(r.elapsed, theme.fg("dim", r.elapsed)) : undefined) ??
		truncateToWidth(left, Math.max(1, width), "…")
	);
}

/**
 * One agent's grid row: `tree light name [type] · goal` on the left and `elapsed · tokens` on the right. Activity stays out of
 * this row; expanding the agent reveals it below, so a changing thought cannot push or join the goal and usage cells.
 */
export function headLine(theme: Theme, r: GridRow, grid: Grid): string {
	const who = padToWidth(paintWho(theme, r), grid.who);
	const goal = paintGoalCell(theme, r, grid.goal);
	const separator = theme.fg("dim", SEPARATOR);
	// A row with nothing after its name ends there, without a dangling separator.
	const left = goal ? ` ${who}${separator}${goal}` : ` ${who}`.trimEnd();
	return withStats(theme, r, left, grid.width);
}

/** Thinking uses the same italic role as a transcript thinking block; tool activity stays dim. */
function paintActivity(theme: Theme, text: string): string {
	return /^↳\s+Thinking\b/i.test(text) ? theme.italic(theme.fg("thinkingText", text)) : theme.fg("dim", text);
}

/**
 * The expanded row's `↳ activity` line: under the goal column when the whole line fits there, else under the name.
 */
export function actionLine(theme: Theme, r: GridRow, grid: Grid): string | undefined {
	if (!r.activity) return undefined;
	const trunk = ` ${theme.fg("dim", r.trunk)}`;
	const text = `${GLYPH.reason} ${r.activity}`;
	const room = grid.width - grid.goalStart;
	const underGoal = room >= UNDER_GOAL_MIN && visibleWidth(text) <= room;
	const lead = underGoal ? padToWidth(trunk, grid.goalStart) : `${trunk}  `;
	return truncateToWidth(`${lead}${paintActivity(theme, text)}`, Math.max(1, grid.width), "…");
}

/**
 * An open agent's detail line, under its name: its model, then cost, cached share, tool calls, worktree and locks
 * right-aligned to the terminal's edge. Type, time and tokens stay on the head row instead of repeating here. While it
 * is too wide the branch leaves the worktree badge, then tool calls, the worktree, cached share and cost leave; with no
 * room for the gap the cells follow the model.
 * Undefined when the agent has none of them yet: an empty line would only take a row.
 */
export function detailLine(theme: Theme, r: GridRow, width: number): string | undefined {
	const lead = ` ${theme.fg("dim", r.trunk)}  `;
	const { model, tools, where, whereShort, locks } = r.detail;
	const cells = {
		model,
		cost: r.cost,
		cached: r.cached,
		tools,
		where,
		locks,
	};
	const color = {
		model: "muted",
		cost: "muted",
		cached: "dim",
		tools: "dim",
		where: "accent",
		locks: "dim",
	} as const;
	type Cell = keyof typeof cells;
	const identity = (key: Cell) => key === "model";
	const keys = () => (Object.keys(cells) as Cell[]).filter((key) => cells[key]);
	if (keys().length === 0) return undefined;
	const plain = () =>
		`${lead}${keys()
			.map((key) => cells[key])
			.join(SEPARATOR)}`;
	const giveWay = [
		() => (cells.where = whereShort),
		() => (cells.tools = ""),
		() => (cells.where = ""),
		() => (cells.cached = ""),
		() => (cells.cost = ""),
	];
	for (const step of giveWay) {
		if (visibleWidth(plain()) <= width) break;
		step();
	}
	const paint = (shown: readonly Cell[]) =>
		shown.map((key) => theme.fg(color[key], cells[key])).join(theme.fg("dim", SEPARATOR));
	const rest = keys().filter((key) => !identity(key));
	const left = `${lead}${paint(keys().filter(identity))}`;
	const right = paint(rest);
	if (rest.length > 0 && visibleWidth(left) + GAP + visibleWidth(right) <= width)
		return `${padToWidth(left, width - visibleWidth(right))}${right}`;
	return truncateToWidth(`${lead}${paint(keys())}`, Math.max(1, width), "…");
}

/**
 * The narrow form (below `GRID_MIN_WIDTH`): `mark name · ✉ N`, then the worktree and the goal under the name. `↳ action` follows from `actionLine`'s narrow sibling, `narrowAction`.
 */
export function narrowLines(theme: Theme, r: GridRow, width: number, goalLine: boolean): string[] {
	const separator = theme.fg("dim", SEPARATOR);
	const who = ` ${paintWho(theme, r)}`;
	const pending = r.pending ? `${separator}${theme.fg("warning", r.pending)}` : "";
	const lines = [withStats(theme, r, who + pending, width)];
	const badge = r.detail.where ? theme.fg("accent", r.detail.where) : "";
	const goal = r.goal ? paintGoal(theme, r.goal, r.lively ? "text" : "muted") : "";
	if (goalLine && (badge || goal)) {
		const text = [badge, goal].filter(Boolean).join(separator);
		lines.push(truncateToWidth(` ${theme.fg("dim", r.trunk)}  ${text}`, Math.max(1, width), "…"));
	}
	return lines;
}

/** The narrow form's `↳ action` line, under the name. */
export function narrowAction(theme: Theme, r: GridRow, width: number): string | undefined {
	if (!r.activity) return undefined;
	const line = ` ${theme.fg("dim", r.trunk)}  ${paintActivity(theme, `${GLYPH.reason} ${r.activity}`)}`;
	return truncateToWidth(line, Math.max(1, width), "…");
}
