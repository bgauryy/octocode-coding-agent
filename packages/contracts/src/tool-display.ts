import { Type, type Static } from "typebox";
import { Value } from "typebox/value";
import { ApplicationAssetSchema } from "./content.ts";

/** A row's lifecycle mark, shared by every surface (the terminal library keeps a structural copy). */
export const UiStateSchema = Type.Union([
	Type.Literal("pending"),
	Type.Literal("running"),
	Type.Literal("waiting"),
	Type.Literal("done"),
	Type.Literal("failed"),
	Type.Literal("stopped"),
]);
export type UiState = Static<typeof UiStateSchema>;

/** Semantic emphasis; each surface maps it to its own colors. */
export const ToneSchema = Type.Union([
	Type.Literal("normal"),
	Type.Literal("muted"),
	Type.Literal("success"),
	Type.Literal("warning"),
	Type.Literal("error"),
]);
export type Tone = Static<typeof ToneSchema>;

/** What a tool does, for icons and grouping; the same set as ACP's tool kinds plus `agent`. */
export const ToolKindSchema = Type.Union([
	Type.Literal("read"),
	Type.Literal("edit"),
	Type.Literal("delete"),
	Type.Literal("move"),
	Type.Literal("search"),
	Type.Literal("execute"),
	Type.Literal("fetch"),
	Type.Literal("think"),
	Type.Literal("agent"),
	Type.Literal("other"),
]);
export type ToolKind = Static<typeof ToolKindSchema>;

/** Tool kinds that only inspect state and can be folded or batched as exploration. */
export const READ_ONLY_TOOL_DISPLAY_KINDS = ["read", "search", "fetch"] as const;

/** Whether `kind` is one of the read-only tool display kinds (`read`, `search`, `fetch`). */
export function isReadOnlyToolDisplayKind(kind: string | undefined): kind is "read" | "search" | "fetch" {
	return kind === "read" || kind === "search" || kind === "fetch";
}

/** Every block carries `text`: its plain rendering, the fallback for a surface that does not know the block's type. */
const text = { text: Type.String() };
const full = { full: Type.Optional(ApplicationAssetSchema) };

const TextBlockSchema = Type.Object({
	type: Type.Literal("text"),
	...text,
	/** Which end a collapsed view keeps: the start (default) or the end (a log). */
	preview: Type.Optional(Type.Union([Type.Literal("head"), Type.Literal("tail")])),
	tone: Type.Optional(ToneSchema),
	...full,
});
const OutputBlockSchema = Type.Object({
	type: Type.Literal("output"),
	...text,
	command: Type.Optional(Type.String()),
	exitCode: Type.Optional(Type.Integer()),
	signal: Type.Optional(Type.String()),
	timedOut: Type.Optional(Type.Literal(true)),
	...full,
});
const DiffFileSchema = Type.Object({
	path: Type.String(),
	operation: Type.Union([Type.Literal("add"), Type.Literal("delete"), Type.Literal("modify"), Type.Literal("move")]),
	from: Type.Optional(Type.String()),
	additions: Type.Integer({ minimum: 0 }),
	removals: Type.Integer({ minimum: 0 }),
	/** Unified diff hunks; empty when the change has no text form. */
	patch: Type.String(),
});
const DiffBlockSchema = Type.Object({ type: Type.Literal("diff"), ...text, files: Type.Array(DiffFileSchema) });
const ListItemSchema = Type.Object({
	text: Type.String(),
	state: Type.Optional(UiStateSchema),
	tone: Type.Optional(ToneSchema),
	detail: Type.Optional(Type.String()),
});
const ListBlockSchema = Type.Object({ type: Type.Literal("list"), ...text, items: Type.Array(ListItemSchema) });
const FieldsBlockSchema = Type.Object({
	type: Type.Literal("fields"),
	...text,
	entries: Type.Array(Type.Object({ label: Type.String(), value: Type.String() })),
});
const MarkdownBlockSchema = Type.Object({ type: Type.Literal("markdown"), ...text, ...full });
const PathBlockSchema = Type.Object({
	type: Type.Literal("path"),
	...text,
	label: Type.String(),
	path: Type.String(),
});

/** Column alignment for structured tables (matches `octocode-tui/src/ui/rich/table.rs`). */
export const TableAlignSchema = Type.Union([Type.Literal("left"), Type.Literal("center"), Type.Literal("right")]);
export type TableAlign = Static<typeof TableAlignSchema>;

export const TableBlockSchema = Type.Object({
	type: Type.Literal("table"),
	...text,
	header: Type.Optional(Type.Array(Type.String())),
	rows: Type.Array(Type.Array(Type.String())),
	align: Type.Optional(Type.Array(TableAlignSchema)),
	selected: Type.Optional(Type.Integer({ minimum: 0 })),
});
export type TableBlock = Static<typeof TableBlockSchema>;

/** Recursive node for `TreeBlockSchema` (matches `octocode-tui/src/ui/rich/tree.rs`). */
export const TreeNodeSchema = Type.Cyclic(
	{
		TreeNode: Type.Object({
			label: Type.String(),
			detail: Type.Optional(Type.String()),
			state: Type.Optional(UiStateSchema),
			tone: Type.Optional(ToneSchema),
			collapsed: Type.Optional(Type.Boolean()),
			children: Type.Optional(Type.Array(Type.Ref("TreeNode"))),
		}),
	},
	"TreeNode",
);
export interface TreeNode {
	label: string;
	detail?: string;
	state?: UiState;
	tone?: Tone;
	collapsed?: boolean;
	children?: TreeNode[];
}

export const TreeBlockSchema = Type.Object({
	type: Type.Literal("tree"),
	...text,
	nodes: Type.Array(TreeNodeSchema),
});
export type TreeBlock = Static<typeof TreeBlockSchema>;

/** Progress or capacity gauge (matches `octocode-tui/src/ui/rich/gauge.rs`). */
export const GaugeBlockSchema = Type.Object({
	type: Type.Literal("gauge"),
	...text,
	label: Type.Optional(Type.String()),
	ratio: Type.Number(),
	tone: Type.Optional(ToneSchema),
	line: Type.Optional(Type.Boolean()),
});
export type GaugeBlock = Static<typeof GaugeBlockSchema>;

/** Inline series sparkline (matches `octocode-tui/src/ui/rich/chart.rs`). */
export const SparklineBlockSchema = Type.Object({
	type: Type.Literal("sparkline"),
	...text,
	values: Type.Array(Type.Union([Type.Integer({ minimum: 0 }), Type.Null()])),
	max: Type.Optional(Type.Integer({ minimum: 0 })),
	tone: Type.Optional(ToneSchema),
});
export type SparklineBlock = Static<typeof SparklineBlockSchema>;

export const BarDataSchema = Type.Object({
	label: Type.String(),
	value: Type.Integer({ minimum: 0 }),
	tone: Type.Optional(ToneSchema),
});
export type BarData = Static<typeof BarDataSchema>;

export const BarGroupDataSchema = Type.Object({
	label: Type.Optional(Type.String()),
	bars: Type.Array(BarDataSchema),
});
export type BarGroupData = Static<typeof BarGroupDataSchema>;

/** Grouped horizontal or vertical bar chart (matches `octocode-tui/src/ui/rich/chart.rs`). */
export const BarChartBlockSchema = Type.Object({
	type: Type.Literal("barChart"),
	...text,
	horizontal: Type.Optional(Type.Boolean()),
	groups: Type.Array(BarGroupDataSchema),
});
export type BarChartBlock = Static<typeof BarChartBlockSchema>;

const PointSchema = Type.Tuple([Type.Number(), Type.Number()]);

export const ChartKindSchema = Type.Union([Type.Literal("line"), Type.Literal("scatter")]);
export type ChartKind = Static<typeof ChartKindSchema>;

export const ChartSeriesSchema = Type.Object({
	name: Type.String(),
	points: Type.Array(PointSchema),
	tone: Type.Optional(ToneSchema),
});
export type ChartSeries = Static<typeof ChartSeriesSchema>;

export const ChartAxisSpecSchema = Type.Object({
	title: Type.Optional(Type.String()),
	bounds: Type.Optional(PointSchema),
});
export type ChartAxisSpec = Static<typeof ChartAxisSpecSchema>;

export const ChartMarkerSchema = Type.Union([
	Type.Literal("braille"),
	Type.Literal("dot"),
	Type.Literal("block"),
	Type.Literal("bar"),
	Type.Literal("halfblock"),
]);
export type ChartMarker = Static<typeof ChartMarkerSchema>;

/** Line or scatter chart (matches `octocode-tui/src/ui/rich/chart.rs`). */
export const ChartBlockSchema = Type.Object({
	type: Type.Literal("chart"),
	...text,
	kind: Type.Optional(ChartKindSchema),
	series: Type.Array(ChartSeriesSchema),
	x: Type.Optional(ChartAxisSpecSchema),
	y: Type.Optional(ChartAxisSpecSchema),
	marker: Type.Optional(ChartMarkerSchema),
});
export type ChartBlock = Static<typeof ChartBlockSchema>;

export const CanvasShapeSchema = Type.Union([
	Type.Object({
		shape: Type.Literal("points"),
		points: Type.Array(PointSchema),
		tone: Type.Optional(ToneSchema),
	}),
	Type.Object({
		shape: Type.Literal("line"),
		x1: Type.Number(),
		y1: Type.Number(),
		x2: Type.Number(),
		y2: Type.Number(),
		tone: Type.Optional(ToneSchema),
	}),
	Type.Object({
		shape: Type.Literal("rectangle"),
		x: Type.Number(),
		y: Type.Number(),
		width: Type.Number(),
		height: Type.Number(),
		tone: Type.Optional(ToneSchema),
	}),
	Type.Object({
		shape: Type.Literal("circle"),
		x: Type.Number(),
		y: Type.Number(),
		radius: Type.Number(),
		tone: Type.Optional(ToneSchema),
	}),
	Type.Object({
		shape: Type.Literal("text"),
		x: Type.Number(),
		y: Type.Number(),
		text: Type.String(),
		tone: Type.Optional(ToneSchema),
	}),
]);
export type CanvasShape = Static<typeof CanvasShapeSchema>;

export const CanvasMarkerSchema = Type.Union([
	Type.Literal("braille"),
	Type.Literal("dot"),
	Type.Literal("block"),
	Type.Literal("halfblock"),
]);
export type CanvasMarker = Static<typeof CanvasMarkerSchema>;

/** Vector shapes and labels on a coordinate plane (matches `octocode-tui/src/ui/rich/canvas.rs`). */
export const CanvasBlockSchema = Type.Object({
	type: Type.Literal("canvas"),
	...text,
	x: Type.Optional(PointSchema),
	y: Type.Optional(PointSchema),
	shapes: Type.Array(CanvasShapeSchema),
	marker: Type.Optional(CanvasMarkerSchema),
});
export type CanvasBlock = Static<typeof CanvasBlockSchema>;

/** The block types this version knows. */
export const KnownToolDisplayBlockSchema = Type.Union([
	TextBlockSchema,
	OutputBlockSchema,
	DiffBlockSchema,
	ListBlockSchema,
	FieldsBlockSchema,
	MarkdownBlockSchema,
	PathBlockSchema,
	TableBlockSchema,
	TreeBlockSchema,
	GaugeBlockSchema,
	SparklineBlockSchema,
	BarChartBlockSchema,
	ChartBlockSchema,
	CanvasBlockSchema,
]);
export type KnownToolDisplayBlock = Static<typeof KnownToolDisplayBlockSchema>;
/** Any block, including a type a newer host added: a surface that does not know it shows its `text`. */
export const ToolDisplayBlockSchema = Type.Union([
	KnownToolDisplayBlockSchema,
	Type.Object({ type: Type.String({ minLength: 1 }), ...text }),
]);
export type ToolDisplayBlock = KnownToolDisplayBlock | { type: string; text: string };

export const ToolDisplaySchema = Type.Object({
	/** The tool's display name: `Bash`, `File`, `github/search_code`. */
	title: Type.String(),
	/** What this call does, in a few words: the command, the path and edit count, the query. */
	summary: Type.Optional(Type.String()),
	/** Short qualifiers after the summary: `background`, `timeout 60s`. */
	meta: Type.Optional(Type.Array(Type.String())),
	/** One line per sub-request of a batched call; views fold long lists. */
	subjects: Type.Optional(Type.Array(Type.String())),
	/** The goal the call states, decided on the host. */
	reason: Type.Optional(Type.String()),
	kind: Type.Optional(ToolKindSchema),
	locations: Type.Optional(Type.Array(Type.Object({ path: Type.String(), line: Type.Optional(Type.Integer()) }))),
	/** Overrides the mark the tool's status implies (a question still waiting, a run that was stopped). */
	state: Type.Optional(UiStateSchema),
	/** The one-line result. `stopped` draws a failure as interrupted. */
	outcome: Type.Optional(
		Type.Object({ text: Type.String(), tone: Type.Optional(ToneSchema), stopped: Type.Optional(Type.Literal(true)) }),
	),
	blocks: Type.Array(ToolDisplayBlockSchema),
	/** Blocks shown only when the row is expanded, before the others (a subagent's prompt). */
	preface: Type.Optional(Type.Array(ToolDisplayBlockSchema)),
});
export type ToolDisplay = Static<typeof ToolDisplaySchema>;

/** The block when this version knows its type and shape; undefined means: show its `text`. */
export function knownToolDisplayBlock(block: ToolDisplayBlock): KnownToolDisplayBlock | undefined {
	return Value.Check(KnownToolDisplayBlockSchema, block) ? block : undefined;
}

/** A display as plain text, for surfaces without rich rendering (ACP content, accessibility, tests). */
export function toolDisplayText(display: ToolDisplay, options: { preface?: boolean } = {}): string {
	const head = [display.title, display.summary ? `(${display.summary})` : ""].join("");
	const lines = [
		[head, ...(display.meta ?? [])].join(" · "),
		...(display.subjects ?? []).map((subject) => `  ${subject}`),
		...(display.reason ? [`↳ ${display.reason}`] : []),
		...(display.outcome ? [`⎿ ${display.outcome.text}`] : []),
		...(options.preface ? (display.preface ?? []).map((block) => block.text) : []),
		...display.blocks.map((block) => block.text),
	];
	return lines.filter((line) => line.length > 0).join("\n");
}
