import {
	type Component,
	renderChanged,
	trackRenderChanges,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@octocodeai/octocode-tui";
import { sanitizeTerminalText } from "@octocodeai/octocode-common/sanitize";
import { isMcpToolName } from "@octocodeai/octocode-common/mcp-names";
import { theme } from "../../theme/theme.ts";
import { takesCallReason } from "../permission/native-tools.ts";
import { itemTitle, withItemTitles } from "../render/item-titles.ts";
import { expandHint, plural } from "../shared/text.ts";
import { returnedPurposeBlock } from "./purpose-block.ts";
import { isRecord } from "@octocodeai/octocode-contracts/guards";
import type { ToolDisplayBlock } from "@octocodeai/octocode-contracts";
import {
	cleanPurposeText,
	purposeArguments,
	remainingPurposes,
	statedPurposes,
	type StatedPurpose,
} from "./purpose-data.ts";

/** Aligned with the `⎿` of the result gutter, under the title. */
const INDENT = "  ";
/** Query lines shown before the rest fold into `+K more queries`. */
const MAX_QUERY_LINES = 3;
/** Characters of an agent's goal its title shows; a longer goal is cut there. */
const AGENT_TITLE_GOAL_CHARS = 60;

interface ReasonEntry {
	/** `2 · ` on a numbered query line. */
	prefix: string;
	goal: string;
	/** Reasoning after the goal, in the secondary shade. */
	rest?: string;
	/** A native call's own reason: a backlog ID in it is drawn with its title, once, when the row is built. */
	ours: boolean;
}

/** One statement as a line of text: sanitized, whitespace folded, a native call's backlog IDs drawn with their titles. */
function flatText(text: string, ours: boolean): string {
	const clean = sanitizeTerminalText(text).replace(/\s+/g, " ").trim();
	return ours ? withItemTitles(clean, itemTitle) : clean;
}

/** The call's purpose: one `↳` line per call, or per query when a call has several; a compact preview, or every line wrapped when expanded. */
class ReasonLine implements Component {
	private readonly lines: string[];
	private readonly hidden: number;
	private readonly expanded: boolean;
	constructor(entries: ReasonEntry[], hidden: number, expanded: boolean) {
		this.expanded = expanded;
		this.hidden = hidden;
		this.lines = entries.map((entry) => {
			const lead = theme.italic(theme.fg("toolReason", `↳ ${entry.prefix}${flatText(entry.goal, entry.ours)}`));
			return entry.rest ? lead + theme.italic(theme.fg("dim", ` · ${flatText(entry.rest, entry.ours)}`)) : lead;
		});
	}
	/** The row at the last width, returned as the same array while nothing changed: a transcript draws every row on every frame. */
	private drawn: { width: number; lines: string[] } | undefined;
	render(width: number): string[] {
		if (this.drawn?.width === width) return this.drawn.lines;
		const indent = width > INDENT.length ? INDENT : "";
		const room = width - indent.length;
		const rows =
			room <= 0
				? []
				: this.lines.flatMap((line) => (this.expanded ? wrapTextWithAnsi(line, room) : [truncateToWidth(line, room)]));
		const lines = rows.map((line) => `${indent}${line}`);
		// What the one-line view cuts off, in columns.
		const cut = this.expanded ? 0 : this.lines.reduce((sum, line) => sum + Math.max(0, visibleWidth(line) - room), 0);
		if (room > 0 && (this.hidden > 0 || cut > 0)) {
			const note =
				this.hidden > 0 ? `… +${this.hidden} more quer${this.hidden === 1 ? "y" : "ies"}` : `… +${plural(cut, "char")}`;
			const hint = expandHint();
			lines.push(
				...wrapTextWithAnsi(`${theme.fg("muted", note)}${hint ? ` ${theme.fg("dim", hint)}` : ""}`, room).map(
					(line) => indent + line,
				),
			);
		}
		this.drawn = { width, lines };
		return lines;
	}
	/** A theme change redraws the row in the new colors. */
	invalidate(): void {
		this.drawn = undefined;
		renderChanged(this);
	}
}
trackRenderChanges(ReasonLine.prototype);

function callPurposes(toolName: string, args: unknown): StatedPurpose[] {
	const purposes = statedPurposes(args);
	return takesCallReason(toolName) || isMcpToolName(toolName)
		? purposes
		: purposes.filter((entry) => entry.mainGoal || entry.reasoning);
}

export function toolArgsForDisplay(toolName: string, args: unknown, compactQueries = false): unknown {
	return purposeArguments(args, callPurposes(toolName, args), compactQueries);
}

/** A purpose as one line: the goal (a native call's own reason leads), then the other statements, without repeats or the text the title already shows. */
function entryOf(purpose: StatedPurpose, prefix: string, ours: boolean, shown?: string): ReasonEntry | undefined {
	const order = ours
		? [purpose.reason, purpose.mainGoal, purpose.reasoning]
		: [purpose.mainGoal, purpose.reason, purpose.reasoning];
	const texts = [...new Set(order.filter((text) => text !== undefined && text !== shown))];
	const [goal, ...rest] = texts;
	return goal === undefined ? undefined : { prefix, goal, ...(rest.length ? { rest: rest.join(" · ") } : {}), ours };
}

/** The lines of a call's reason row and how many numbered query lines the collapsed view folds into `+K more queries`. */
function reasonEntries(
	toolName: string,
	args: unknown,
	expanded: boolean,
	shownReason?: string,
): { entries: ReasonEntry[]; hidden: number; fullGoal?: string } {
	const supplied = callPurposes(toolName, args);
	const ours = takesCallReason(toolName);
	const queries = supplied.filter((entry) => entry.row !== undefined);
	const numbered = queries.length >= 2;
	const shown = cleanPurposeText(shownReason);
	const fullGoal = expanded && toolName === "agent" ? agentGoal(args) : undefined;
	const entries = [
		...(fullGoal ? [{ prefix: "", goal: fullGoal, ours: false }] : []),
		...supplied.flatMap((purpose) => {
			if (purpose.row !== undefined && queries.indexOf(purpose) >= (expanded ? queries.length : MAX_QUERY_LINES))
				return [];
			const entry = entryOf(
				purpose,
				numbered && purpose.row !== undefined ? `${purpose.row + 1} · ` : "",
				ours && purpose.row === undefined,
				shown,
			);
			return entry ? [entry] : [];
		}),
	];
	return {
		entries,
		hidden: expanded ? 0 : Math.max(0, queries.length - MAX_QUERY_LINES),
		...(fullGoal ? { fullGoal } : {}),
	};
}

/** The reason row of a tool call, shared by the terminal tool view and the HTML export (which receives it from the session, since `core/` cannot import the tool views). */
export function reasonRow(
	toolName: string,
	args: unknown,
	_structuredContent?: unknown,
	expanded = false,
	shownReason?: string,
): Component | undefined {
	const { entries, hidden } = reasonEntries(toolName, args, expanded, shownReason);
	return entries.length === 0 ? undefined : new ReasonLine(entries, hidden, expanded);
}

/**
 * The per-query reasons of a call as data for a client that draws the row itself: a `list` block led by `↳ `, one item
 * per line of the expanded row (`1 · goal`, its reasoning in `detail`), numbered queries in order. The full goal of an
 * agent whose title cut it comes first with `tone: "muted"`, marking a line only the expanded row shows. Absent when
 * the display's one-line `reason` already says all of it; a call whose only statement is not that reason (an MCP or
 * feature call's `mainGoal`) still gets its line, as the terminal's reason row draws it.
 */
export function reasonListBlock(toolName: string, args: unknown, reason?: string): ToolDisplayBlock | undefined {
	const { entries, fullGoal } = reasonEntries(toolName, args, true);
	const only = entries.length === 1 ? entries[0] : undefined;
	if (entries.length === 0 || (only && !only.rest && !fullGoal && only.goal === cleanPurposeText(reason)))
		return undefined;
	const items = entries.map((entry, index) => ({
		text: `${entry.prefix}${flatText(entry.goal, entry.ours)}`,
		...(entry.rest ? { detail: flatText(entry.rest, entry.ours) } : {}),
		...(fullGoal && index === 0 ? { tone: "muted" as const } : {}),
	}));
	return {
		type: "list",
		text: items.map((item) => `\u21B3 ${item.text}${item.detail ? ` \u00B7 ${item.detail}` : ""}`).join("\n"),
		items,
	};
}

/** An agent's goal when its title cut it. */
function agentGoal(args: unknown): string | undefined {
	const goal = isRecord(args) ? cleanPurposeText(args.goal) : undefined;
	return goal && goal.length > AGENT_TITLE_GOAL_CHARS ? goal : undefined;
}

/**
 * The result's explicit metadata, excluding values its corresponding call query already shows.
 */
export function purposeRows(
	toolName: string,
	args: unknown,
	structuredContent?: unknown,
	expanded = false,
): Component | undefined {
	const supplied = callPurposes(toolName, args);
	const remaining = remainingPurposes(statedPurposes(structuredContent, true), supplied);
	return returnedPurposeBlock(remaining, undefined, expanded);
}
