import { Type, type Static } from "typebox";
import { ApplicationProviderKindSchema } from "./application-model.ts";
import { u32, u64 } from "./integer-bounds.ts";
import { StringEnum } from "./schema.ts";
import { closed, frame, TerminalPermissionModeSchema, TerminalStatusToneSchema } from "./terminal-shared.ts";

/** `ChipParts`: the permission chip. */
const PermissionChipSchema = Type.Object(
	{
		icon: Type.String(),
		mode: TerminalPermissionModeSchema,
		counters: Type.String(),
		key: Type.String(),
		/** The narrow form of the mode (`CHIPS[mode].short`), added by the host. */
		short: Type.Optional(Type.String()),
		/** The mode's theme colour (`CHIPS[mode].color`), added by the host. */
		tone: Type.Optional(StringEnum(["accent", "muted", "warning"] as const)),
	},
	closed,
);

/** One styled run of the footer's `Σ` total, composed by the host. */
const SigmaRunSchema = Type.Object(
	{ text: Type.String(), tone: StringEnum(["text", "warning", "muted", "dim"] as const) },
	closed,
);

export const ChecklistItemStateSchema = StringEnum([
	"pending",
	"running",
	"waiting",
	"done",
	"failed",
	"stopped",
] as const);
export type ChecklistItemState = Static<typeof ChecklistItemStateSchema>;

export const ChecklistItemKindSchema = StringEnum(["step", "subagent"] as const);
export type ChecklistItemKind = Static<typeof ChecklistItemKindSchema>;

/** One live task checklist row shown under the working line (an active backlog step or a subagent). */
export const ChecklistItemSchema = Type.Object(
	{
		id: Type.String({ minLength: 1 }),
		label: Type.String(),
		state: ChecklistItemStateSchema,
		kind: ChecklistItemKindSchema,
		/** Optional secondary detail (e.g. step callback status or the subagent's current tool activity). */
		detail: Type.Optional(Type.String()),
		/** Epoch ms when the item started running (non-negative; drives the row's elapsed clock). */
		startedAt: Type.Optional(Type.Number({ minimum: 0 })),
	},
	closed,
);
export type ChecklistItem = Static<typeof ChecklistItemSchema>;

/**
 * `FooterState` (`octocode/ui/footer/state.ts`) serialized: `reported` (a set) becomes an array. The folder, home and
 * session name live in `host.meta` only; the activity light and the busy flag are the client's, derived from the
 * application stream.
 */
export const TerminalFooterStateSchema = Type.Object(
	{
		githubToken: Type.Optional(Type.Boolean()),
		model: Type.Optional(Type.String()),
		kind: Type.Optional(ApplicationProviderKindSchema),
		thinking: Type.Optional(Type.String()),
		context: Type.Optional(
			Type.Object(
				{
					percent: Type.Union([Type.Number(), Type.Null()]),
					window: u64(),
					compactAt: Type.Optional(u64()),
				},
				closed,
			),
		),
		usage: Type.Object(
			{
				input: u64(),
				cacheRead: u64(),
				cacheWrite: Type.Optional(u64()),
				output: u64(),
				cost: Type.Number(),
				unpriced: Type.Boolean(),
			},
			closed,
		),
		/** Where the context gauge turns red, as a percent of the window; absent without `context`. Added by the host. */
		contextAlarmAt: Type.Optional(Type.Number()),
		/** The session's cached share of the prompt, in whole percent; absent until a cache read. Added by the host. */
		cachedPercent: Type.Optional(Type.Number()),
		/** The `Σ` total as styled runs; absent when nothing was spent. Added by the host. */
		sigma: Type.Optional(Type.Array(SigmaRunSchema)),
		planBilled: Type.Optional(Type.Object({ replies: u64(), cost: Type.Number() }, closed)),
		reported: Type.Optional(Type.Array(Type.String())),
		/** `LiveAgent`s: this session's live descendants. */
		live: Type.Optional(
			Type.Array(
				Type.Object(
					{
						id: Type.String(),
						parentId: Type.Optional(Type.String()),
						cost: Type.Number(),
						unpriced: Type.Boolean(),
						billing: Type.Optional(StringEnum(["plan", "metered"] as const)),
						input: Type.Optional(u64()),
						cacheRead: Type.Optional(u64()),
						output: Type.Optional(u64()),
					},
					closed,
				),
			),
		),
		quota: Type.Optional(
			Type.Object(
				{ label: Type.String(), usedFraction: Type.Number(), resetsAt: Type.Optional(Type.Number()) },
				closed,
			),
		),
		compactions: Type.Optional(u32()),
		chip: Type.Optional(PermissionChipSchema),
		/** Reports and artifacts saved this session (distinct paths) and the newest one's name. Counts only: Rust decides the row. */
		outputs: Type.Optional(Type.Object({ count: u32(), last: Type.Optional(Type.String()) }, closed)),
		/** Distinct sources the session consulted, by kind: web pages and searches, files read (by resolved path), MCP tools used. */
		sources: Type.Optional(Type.Object({ web: u32(), files: u32(), mcp: u32() }, closed)),
		/**
		 * Subagents by state: `live` now, `done`, `stopped` and `failed` since the session began, `mergeReady` isolated results waiting on
		 * `refs/octocode/<id>` for `/agents merge`.
		 */
		agents: Type.Optional(
			Type.Object(
				{ live: u32(), done: u32(), failed: u32(), stopped: Type.Optional(u32()), mergeReady: u32() },
				closed,
			),
		),
		/** Files this session changed, net (a file created and deleted again is not counted), and the lines added and removed. */
		changes: Type.Optional(
			Type.Object({ added: u32(), modified: u32(), deleted: u32(), plus: u64(), minus: u64() }, closed),
		),
		/** Live task checklist items (active backlog steps and/or active/recent subagents) for the working-line checklist. */
		checklist: Type.Optional(Type.Array(ChecklistItemSchema)),
	},
	closed,
);
export type TerminalFooterState = Static<typeof TerminalFooterStateSchema>;

export const TerminalHostFooterSchema = frame("host.footer", {
	/** `null` outside a repository or on a detached HEAD. */
	branch: Type.Union([Type.String(), Type.Null()]),
	statuses: Type.Array(
		Type.Object({ key: Type.String(), text: Type.String(), tone: Type.Optional(TerminalStatusToneSchema) }, closed),
	),
	state: TerminalFooterStateSchema,
});
