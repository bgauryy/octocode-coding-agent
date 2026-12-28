import { sanitizeTerminalText } from "@octocodeai/octocode-common/sanitize";
import { GLYPH } from "@octocodeai/octocode-tui";
import type { ToolDefinition } from "../../core/features/index.ts";
import { displayText, textResultDisplay } from "../render/display.ts";
import { itemTitle, withItemTitles } from "../render/item-titles.ts";
import { timingOf } from "../render/rows.ts";
import { resultBlock, toolHeader } from "../render/tool.ts";
import { clip } from "../shared/text.ts";
import { contentText } from "../shared/util.ts";
import { styleBacklogHeadline, styleBacklogLines, styleBacklogSummary } from "./tool-style.ts";
import { type BacklogToolDetails, backlogSummary } from "./tool-text.ts";

/** The operations whose whole result is the body: the others start with a line the summary already says. */
const isRead = (op: unknown): boolean => op === "list" || op === "get";

type StepState = "pending" | "running" | "waiting" | "done" | "stopped";
interface StepItem {
	text: string;
	state: StepState;
	detail?: string;
}

const TASK_LINE = /^\s*(?:- )?(T\d+) \[(todo|ongoing|done|dropped)\] (.*)$/;
const CHECK_LINE = /^\s*(?:- \[([ x~!-])\]|([☐▶✓✗⊘])) (.*)$/u;
const WHY_LINE = /^\s+why: (.*)$/;
const TASK_STATE: Record<string, StepState> = { todo: "pending", ongoing: "running", done: "done", dropped: "stopped" };
const CHECK_STATE: Record<string, StepState> = {
	" ": "pending",
	x: "done",
	"~": "running",
	"!": "waiting",
	"-": "stopped",
	"☐": "pending",
	"▶": "running",
	"✓": "done",
	"✗": "stopped",
	"⊘": "stopped",
};
const BLOCKED = /\((?:blocked by|waiting)[^)]*\)/i;

/** One step line as a list item: the task id and goal, with its result (` — …`) as the detail; undefined for any other line. */
function stepItem(line: string): StepItem | undefined {
	const task = TASK_LINE.exec(line);
	const check = task ? undefined : CHECK_LINE.exec(line);
	if (!task && !check) return undefined;
	const body = task ? `${task[1]} ${task[3]}` : check![3];
	const [goal, ...result] = body.split(" \u2014 ");
	const state = task ? TASK_STATE[task[2]] : CHECK_STATE[check![1] ?? check![2]];
	return {
		text: goal.trim(),
		state: state !== "done" && state !== "stopped" && BLOCKED.test(goal) ? "waiting" : state,
		...(result.length ? { detail: result.join(" \u2014 ").trim() } : {}),
	};
}

/**
 * A result's step lines as one list block with their progress (`2/5`), and the rest of its text as prose; no block
 * when it holds no step line. A `why:` line under a step joins its detail; a `Steps (N):` heading is the list's own.
 */
export function stepChecklist(text: string): { list?: { items: StepItem[]; progress: string }; prose: string } {
	const items: StepItem[] = [];
	const prose: string[] = [];
	/** The previous line was a step or one of its `why:` lines. */
	let inStep = false;
	for (const line of text.split("\n")) {
		const step = stepItem(line);
		const why: RegExpExecArray | null = inStep ? WHY_LINE.exec(line) : null;
		if (step) items.push(step);
		else if (why) items[items.length - 1].detail = [items[items.length - 1].detail, why[1]].filter(Boolean).join(" · ");
		else if (!/^Steps \(\d+\):$/.test(line)) prose.push(line);
		inStep = step !== undefined || why !== null;
	}
	if (items.length === 0) return { prose: text };
	const done = items.filter((item) => item.state === "done").length;
	return {
		list: { items, progress: `${done}/${items.length}` },
		prose: prose
			.join("\n")
			.replace(/\n{3,}/g, "\n\n")
			.trim(),
	};
}

/** Operation, item and title shared by backlog and backlogPlan rows. */
function target(call: Record<string, unknown>, limit?: number): string {
	const shown = (value: unknown, max: number) => (limit === undefined ? String(value) : clip(String(value), max));
	// `backlogPlan` writes the entries of `items`: one entry is named like a single call, several by their count.
	const items = Array.isArray(call.items) ? (call.items as unknown[]) : [];
	const only = items.length === 1 && items[0] !== null && typeof items[0] === "object" ? items[0] : {};
	const args: Record<string, unknown> = { ...call, ...only };
	// Older sessions stored a single change at the top level. A batch has no single destination state.
	const legacyChange = !Array.isArray(call.items) && (call.op === "update" || call.op === "edit" || call.op === "add");
	const origin = args.from ?? args.derivedFrom;
	const words = args.query ?? args.inTitle;
	return [
		args.op,
		args.id,
		items.length > 1 ? entryNames(items) : "",

		(items.length === 1 || legacyChange) && args.state ? `${GLYPH.arrow} ${shown(args.state, 20)}` : "",
		origin ? `from ${shown(origin, 20)}` : "",
		args.title ? `"${shown(args.title, 80)}"` : "",
		words ? `"${shown(words, 80)}"` : "",
	]
		.filter(Boolean)
		.join(" ");
}

/** Several entries by their ids (the first few), else by their count. */
function entryNames(items: readonly unknown[]): string {
	const ids = items.map((entry) =>
		entry !== null && typeof entry === "object" ? (entry as { id?: unknown }).id : undefined,
	);
	if (!ids.every((id): id is string => typeof id === "string" && id !== "")) return `${items.length} items`;
	return ids.length > 4 ? `${ids.slice(0, 4).join(", ")} +${ids.length - 4}` : ids.join(", ");
}

/**
 * What each row's result said about itself, for its header: `B561 → done · Title` heads the row, so the result draws
 * no `⎿` line saying it again. Keyed by the row's render state; the header reads it on its next draw.
 */
const headlines = new WeakMap<object, { summary: string; meta?: string }>();

type Renderers = Pick<ToolDefinition, "display" | "renderCall" | "renderResult">;

/** The transcript, web and export rendering both backlog tools share; `title` heads the row. */
export function backlogRenderers(title: string): Renderers {
	return {
		display(input) {
			const args = (input.args ?? {}) as Record<string, unknown>;
			const kind: "read" | "other" = isRead(args.op) ? "read" : "other";
			const head = {
				title,
				summary: target(args),
				kind,
				blocks: [],
			};
			if (!input.result || input.status === "failed") return textResultDisplay(head, input);
			const text = displayText(input.result);
			const read = isRead(args.op);
			const body = (read ? text : text.split("\n").slice(1).join("\n")).trim();
			const summary = backlogSummary(args.op, input.result.details ?? {}, text);
			const { list, prose } = stepChecklist(body);
			return {
				...head,
				...(list ? { meta: [list.progress] } : {}),
				// A change says its result once, as the summary; a read keeps the call as the summary and the count as the outcome.
				...(read ? { outcome: { text: summary } } : { summary }),
				blocks: [
					...(list
						? [{ type: "list" as const, text: list.items.map((item) => item.text).join("\n"), items: list.items }]
						: []),
					...(prose ? [{ type: "text" as const, text: prose }] : []),
				],
			};
		},
		renderCall(args, theme, context) {
			const call = (args ?? {}) as Record<string, unknown>;
			// The result's headline replaces the call once it is known: it names the operation, item and title.
			const headline = context.state && typeof context.state === "object" ? headlines.get(context.state) : undefined;
			return toolHeader(theme, context, title, target(call, 80), headline ? { styled: headline } : {});
		},
		renderResult(result, _options, theme, context) {
			const text = contentText(result.content);
			const details = (result.details ?? {}) as BacklogToolDetails;
			const op = (context.args as { op?: unknown } | undefined)?.op;
			// A progress line (a review running) is not the outcome: show it as is, without a headline.
			if (context.isPartial) return resultBlock(theme, context, { summary: text.split("\n", 1)[0] ?? "" });
			const plain = context.isError ? undefined : backlogSummary(op, details, text);
			const styledSummary = plain === undefined ? undefined : styleBacklogSummary(theme, plain);
			const parts = plain === undefined ? undefined : styleBacklogHeadline(theme, plain);
			const summary =
				plain === undefined ? (text.split("\n", 1)[0] ?? "") : styledSummary ? plain : withItemTitles(plain, itemTitle);
			const body = context.isError || !isRead(op) ? text.split("\n").slice(1).join("\n") : text;
			// A successful change is told by the header: the `⎿` line stays for reads, errors and a result with no headline.
			const headline =
				context.isError || isRead(op) || plain === undefined
					? undefined
					: parts
						? { summary: parts.change, ...(parts.title ? { meta: parts.title } : {}) }
						: { summary: theme.fg("toolOutput", sanitizeTerminalText(plain).replace(/\s+/g, " ").trim()) };
			const key = context.state && typeof context.state === "object" ? context.state : undefined;
			if (key) {
				const before = headlines.get(key);
				if (headline === undefined) headlines.delete(key);
				else headlines.set(key, headline);
				// The header drew before this result: redraw it once with the headline.
				const changed = before?.summary !== headline?.summary || before?.meta !== headline?.meta;
				if (changed && context.invalidate) {
					const invalidate = context.invalidate;
					queueMicrotask(() => invalidate());
				}
			}
			const told = key !== undefined && headline !== undefined;
			return resultBlock(theme, context, {
				summary: told ? "" : summary,
				...(styledSummary && !told ? { styledSummary } : {}),
				// Item and task lines get the board's colours; the text is the one the model read.
				...(context.isError ? { body } : { lines: body ? styleBacklogLines(theme, body) : [] }),
				...timingOf(result.details),
			});
		},
	};
}
