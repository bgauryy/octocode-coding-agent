import {
	QUESTION_LIMITS,
	type Question,
	type TableAlign,
	type TableBlock,
	type ToolDisplay,
	type ToolDisplayBlock,
} from "@octocodeai/octocode-contracts";
import { choice, confirm, text } from "../../../ask/question.ts";
import { clip } from "../../../shared/text.ts";

/** What a `render` call carries, as the tool's schema declares it. */
export interface RenderParams {
	type: "status" | "table" | "confirm" | "form";
	title: string;
	body?: string;
	rows?: string[][];
	fields?: { id: string; label: string; options?: string[] }[];
	permission?: boolean;
}

export const MAX_FIELDS = 6;
export const MAX_ROWS = 50;
export const MAX_COLUMNS = 8;
const MAX_CELL = 40;
const MAX_RICH_CELL = 160;
const MAX_OPTIONS = 8;
/** Matches numeric, currency, percentage, and duration cells for right-alignment in structured tables. */
const NUMERIC_CELL =
	/^[~≈±<>≤≥+-]?\s*[$€£¥]?\s*[+-]?\d+(?:,\d{3})*(?:\.\d+)?(?:\s*(?:%|x|×|ns|µs|us|ms|s|m|h|d|B|KB|MB|GB|TB|KiB|MiB|GiB|[kKMGT]))?$/;
/** The id of the question that asks the user to accept before the agent goes on. */
export const PROCEED_ID = "proceed";

/** The question every type that needs the user's yes ends with: `confirm` itself, or `permission: true`. */
const proceed = (title: string, body?: string): Question => ({ ...confirm(PROCEED_ID, title, body) });

/**
 * The questions a call asks, through the same dialog askUser uses: none for a display that sets no `permission`. A form
 * field is a text question, or a choice when it lists options; `permission` adds the accept step last.
 */
export function questionsOf(params: RenderParams): Question[] {
	if (params.type === "confirm") return [proceed(params.title, params.body)];
	if (params.type === "table" && (!params.rows || params.rows.length === 0)) throw new Error("table needs rows.");
	const accept = params.permission ? [proceed(`Proceed: ${params.title}?`, params.body)] : [];
	if (params.type !== "form") return accept;
	if (params.fields === undefined || params.fields.length === 0) throw new Error("form needs fields.");
	if (params.fields.length > MAX_FIELDS) throw new Error(`form takes at most ${MAX_FIELDS} fields.`);
	const ids = new Set<string>();
	const fields = params.fields.map((field): Question => {
		if (!field.id?.trim() || field.id === PROCEED_ID || ids.has(field.id))
			throw new Error(`form field id "${field.id}" is empty, reserved or repeated.`);
		if (field.id.length > QUESTION_LIMITS.id)
			throw new Error(`form field id exceeds ${QUESTION_LIMITS.id} characters.`);
		ids.add(field.id);
		const options = field.options ?? [];
		if (options.length === 0) return text(field.id, field.label);
		if (options.length < 2 || options.length > MAX_OPTIONS)
			throw new Error(`field "${field.id}" takes 2-${MAX_OPTIONS} options, or none for text.`);
		const question = choice(field.id, field.label, options, {
			writeIn: { label: "Write an answer", title: field.label },
		});
		return question;
	});
	return [...fields, ...accept];
}

/** One cell on one line, at most `max` characters. Unknown: cells are model output, unvalidated. */
const cellText = (cell: unknown, max = MAX_CELL): string => clip(String(cell).replace(/\s+/g, " "), max);
const richCellText = (cell: unknown): string => cellText(cell, MAX_RICH_CELL);

/** What a drawn table holds of the rows it was given: its rows below the header, its columns and its clipped cells. */
export interface TableShown {
	rows: { shown: number; total: number };
	columns: { shown: number; total: number };
	/** Cells cut in the plain-text fallback. */
	clippedCells: number;
	/** Cells cut in the structured table. */
	richClippedCells: number;
}

/** Count only cells actually drawn, after the same single-line normalization as both display formats. */
export function tableShown(rows: readonly (readonly string[])[] | undefined): TableShown {
	const all = rows ?? [];
	const kept = all.slice(0, MAX_ROWS + 1);
	const total = all.reduce((count, row) => Math.max(count, row.length), 0);
	const shown = Math.min(MAX_COLUMNS, Math.max(0, ...kept.map((row) => row.length)));
	const lengths = kept.flatMap((row) =>
		row.slice(0, MAX_COLUMNS).map((cell) => cellText(cell, Number.MAX_SAFE_INTEGER).length),
	);
	return {
		rows: { shown: Math.max(0, kept.length - 1), total: Math.max(0, all.length - 1) },
		columns: { shown, total },
		clippedCells: lengths.filter((length) => length > MAX_CELL).length,
		richClippedCells: lengths.filter((length) => length > MAX_RICH_CELL).length,
	};
}

/** A table as aligned plain text, bounded: the first row is the header, followed by a rule. */
function tableText(rows: readonly (readonly string[])[] | undefined): string {
	const cells = (rows ?? [])
		.slice(0, MAX_ROWS + 1)
		.map((row) => row.slice(0, MAX_COLUMNS).map((cell) => cellText(cell)));
	const widths = Array.from({ length: Math.max(0, ...cells.map((row) => row.length)) }, (_, at) =>
		Math.max(...cells.map((row) => (row[at] ?? "").length)),
	);
	const line = (row: string[]) =>
		widths
			.map((size, at) => (row[at] ?? "").padEnd(size))
			.join("  ")
			.trimEnd();
	const lines = cells.map(line);
	if (lines.length > 1) lines.splice(1, 0, widths.map((size) => "-".repeat(size)).join("  "));
	const more = (rows?.length ?? 0) - MAX_ROWS - 1;
	return [...lines, ...(more > 0 ? [`… ${more} more rows`] : [])].join("\n");
}

/** Structured table block for rich surfaces, keeping the plain-text table in `.text` for fallback surfaces. */
function tableBlock(rows: readonly (readonly string[])[] | undefined): TableBlock | undefined {
	const all = rows ?? [];
	if (all.length === 0) return undefined;
	const plain = tableText(all);
	const header = all[0].slice(0, MAX_COLUMNS).map(richCellText);
	const dataRows = all.slice(1, MAX_ROWS + 1).map((row) => row.slice(0, MAX_COLUMNS).map(richCellText));
	const colCount = Math.max(header.length, ...dataRows.map((row) => row.length));
	const align: TableAlign[] = Array.from({ length: colCount }, (_, col) => {
		const values = dataRows.map((row) => row[col] ?? "").filter((value) => value.length > 0);
		return values.length > 0 && values.every((value) => NUMERIC_CELL.test(value)) ? "right" : "left";
	});
	const more = all.length - MAX_ROWS - 1;
	const tableRows = more > 0 ? [...dataRows, [`… ${more} more rows`]] : dataRows;
	return {
		type: "table",
		header,
		rows: tableRows,
		...(align.some((entry) => entry === "right") ? { align } : {}),
		text: plain,
	};
}

/** Parses structured form answer lines (`"label" → value` or `label: value`); returns undefined if any line is unstructured. */
function formEntries(rest: readonly string[]): { label: string; value: string }[] | undefined {
	const lines = rest.map((line) => line.trim()).filter(Boolean);
	if (lines.length === 0) return undefined;
	const entries: { label: string; value: string }[] = [];
	for (const line of lines) {
		const arrow = /^"([^"]+)"\s*→\s*(.+)$/.exec(line);
		if (arrow) {
			const label = arrow[1].trim();
			const value = arrow[2].trim();
			if (label && value) {
				entries.push({ label, value });
				continue;
			}
		}
		const colon = /^([^:\n]+?):\s+(.+)$/.exec(line);
		if (colon) {
			const label = colon[1].trim();
			const value = colon[2].trim();
			if (label && value) {
				entries.push({ label, value });
				continue;
			}
		}
		return undefined;
	}
	return entries;
}

/** What the row shows for a call: the title, a status body or a table, and the call's result line. */
export function displayOf(params: Partial<RenderParams>, result: string | undefined, failed: boolean): ToolDisplay {
	const [first = "", ...rest] = (result ?? "").trim().split("\n");
	const restText = rest.join("\n").trim();
	const blocks: ToolDisplayBlock[] = [];
	if (params.type === "table") {
		const table = tableBlock(params.rows);
		if (table) blocks.push(table);
	} else if (params.body) {
		blocks.push(
			params.type === "status" || params.type === "confirm"
				? { type: "markdown", text: params.body }
				: { type: "text", text: params.body },
		);
	}
	if (restText) {
		const entries = params.type === "form" ? formEntries(rest) : undefined;
		blocks.push(entries ? { type: "fields", entries, text: restText } : { type: "text", text: restText });
	}
	return {
		title: "Render",
		summary: [params.type, params.title].filter(Boolean).join(": "),
		kind: "other",
		...(result && first ? { outcome: { text: first, ...(failed ? { tone: "error" as const } : {}) } } : {}),
		blocks,
	};
}
