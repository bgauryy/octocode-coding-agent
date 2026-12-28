import { Type, type Static } from "typebox";
import { StringEnum } from "./schema.ts";
import {
	AppearanceSchema,
	closed,
	frame,
	QueueModeSchema,
	TERMINAL_BRIDGE_PROTOCOL_VERSION,
	TerminalColorModeSchema,
} from "./terminal-shared.ts";
import { u16, u32, u64 } from "./integer-bounds.ts";
import { NextStepsSchema } from "./host-turn-ports.ts";
import { WarningEntrySchema } from "./warnings.ts";

/** The bridge's own host → client frames: who the host is, its settings, the footer, the commands and the queue. */

export { U16_MAX, U32_MAX, U64_MAX, u16, u32, u64 } from "./integer-bounds.ts";

// ---------------------------------------------------------------------------------------------------------------
// The settings inside host.meta
// ---------------------------------------------------------------------------------------------------------------

/** How the client reads the wheel, draws the scrollbar and parses keys; the host resolves each from settings and env. */
export const TerminalInteractionSchema = Type.Object(
	{
		/** `terminalWheelModel()`: one event per line, or one per notch. */
		wheelModel: StringEnum(["per-line", "per-notch"] as const),
		scrollbar: StringEnum(["auto", "always", "hidden"] as const),
		/** Kitty keyboard flags may be negotiated (`OCTOCODE_TUI_KITTY` is not `0`). */
		kitty: Type.Boolean(),
		escTimeoutMs: u64(),
		pasteTimeoutMs: u64(),
		/** The notices a mouse-capture toggle and a selection attempt show, worded by the host. */
		mouseNotices: Type.Object({ on: Type.String(), off: Type.String(), selectionHint: Type.String() }, closed),
	},
	closed,
);

/** Every display setting the client draws with; defaults equal `core/settings-defaults.ts`. */
export const TerminalHostSettingsSchema = Type.Object(
	{
		/** True whenever screen-reader mode is on. */
		reducedMotion: Type.Boolean(),
		screenReader: Type.Boolean(),
		showTerminalProgress: Type.Boolean(),
		quietStartup: Type.Union([Type.Boolean(), Type.Literal("header")]),
		hideThinkingBlock: Type.Boolean(),
		showImages: Type.Boolean(),
		/** `terminal.imageWidthCells`: the preferred inline image width. */
		imageWidthCells: u16(1),
		outputPad: Type.Union([Type.Literal(0), Type.Literal(1)]),
		editorPaddingX: u16(),
		autocompleteMaxVisible: u16(1),
		doubleEscapeAction: StringEnum(["fork", "tree", "none"] as const),
		treeFilterMode: Type.String(),
		codeBlockIndent: Type.String(),
		/** `markdown.mermaid`: `final` draws Mermaid fences as diagrams once a reply is final; `off` draws them as code. Absent means `final`. */
		mermaidRendering: Type.Optional(StringEnum(["off", "final"] as const)),
		wheelScrollLines: Type.Union([Type.Literal("auto"), u64(1)]),
		copyOnSelect: Type.Boolean(),
		emojiMarks: Type.Boolean(),
		toolBands: Type.Boolean(),
		surfaceFills: Type.Boolean(),
		showHardwareCursor: Type.Boolean(),
		/** The resolved editor command; the host fills `$VISUAL`/`$EDITOR` into it, so empty means none. */
		externalEditor: Type.String(),
		/** What the client prints on the main screen after it exits. */
		fullscreenExitOutput: StringEnum(["transcript", "resume-hint"] as const),
		/**
		 * `terminal.rustTuiExtras`: optional behaviour (context menus, middle click, the horizontal wheel, sixel
		 * and half-block images, the image preview).
		 */
		extras: Type.Boolean(),
		/** Row hover and tooltips: on, except inside a terminal multiplexer and in screen-reader mode. */
		hover: Type.Boolean(),
		frameQueueLimitBytes: Type.Union([u64(1), Type.Null()]),
		interaction: TerminalInteractionSchema,
	},
	closed,
);
export type TerminalHostSettings = Static<typeof TerminalHostSettingsSchema>;

// ---------------------------------------------------------------------------------------------------------------
// host.meta
// ---------------------------------------------------------------------------------------------------------------

/** One count per backlog state (`STATES`). */
const BacklogStatesSchema = Type.Object(
	{
		backlog: u32(),
		todo: u32(),
		ongoing: u32(),
		done: u32(),
	},
	closed,
);

const tokenNames = Type.Array(Type.String({ minLength: 1 }));
export const TerminalHostThemeSchema = Type.Object(
	{
		name: Type.String({ minLength: 1 }),
		appearance: Type.Optional(AppearanceSchema),
		/**
		 * Every token resolved to `#rrggbb`, `vars` included; the client resolves nothing. A `dim` token holds its colour
		 * before it is made faint; a `defaults` token holds the terminal colour assumed until the client knows its own.
		 */
		colors: Type.Record(Type.String(), Type.String({ pattern: "^#[0-9a-fA-F]{6}$" })),
		/** Foreground tokens drawn faint (SGR 2) over their colour, as the generated `system` theme declares them. */
		dim: Type.Optional(tokenNames),
		/** Tokens that follow the terminal's own foreground or background (a theme value of `""`). */
		defaults: Type.Optional(tokenNames),
		/**
		 * Tokens whose theme value is a palette index (0-255), as the theme wrote it. `colors` still holds the index's
		 * xterm colour for a client that ignores this; a client that reads it draws the index, so the terminal's own
		 * palette picks the colour, and never blends it.
		 */
		indexed: Type.Optional(Type.Record(Type.String(), Type.Integer({ minimum: 0, maximum: 255 }))),
		/** What the host knows of the terminal: its light or dark report, or its `COLORFGBG` reading. */
		terminal: Type.Optional(Type.Object({ appearance: AppearanceSchema }, closed)),
	},
	closed,
);

/** One kind of the startup status strip (`Context ✓ · Skills ✓ 17 · Model ✓`): its state, count and ctrl+o line. */
export const TerminalStripEntrySchema = Type.Object(
	{
		label: Type.String({ minLength: 1, maxLength: 32 }),
		state: StringEnum(["ready", "attention", "broken", "off"] as const),
		/** Shown after the glyph; left out for the one ready item. */
		count: Type.Optional(Type.String({ maxLength: 16 })),
		/** What the expanded strip says beside the label (where the items came from). */
		detail: Type.Optional(Type.String({ maxLength: 400 })),
	},
	closed,
);

export const TerminalStartupSchema = Type.Object(
	{
		/** The `session_start` reason. */
		reason: StringEnum(["startup", "new", "resume", "fork", "reload"] as const),
		hasMessages: Type.Boolean(),
		/** `BacklogCounts` read once at this session start; absent when the board cannot be read. */
		backlog: Type.Optional(
			Type.Object({ items: BacklogStatesSchema, epics: BacklogStatesSchema, closed: u32() }, closed),
		),
		/** The status strip's kinds in order; absent when the host has none to show. */
		strip: Type.Optional(Type.Array(TerminalStripEntrySchema, { maxItems: 8 })),
	},
	closed,
);

/** The terminal multiplexer the client runs in (`detectMultiplexer`, `packages/common/src/multiplexer.ts`). */
export const TerminalMultiplexerSchema = Type.Object(
	{
		kind: StringEnum(["tmux", "screen", "zellij"] as const),
		/**
		 * A DCS passthrough envelope reaches the terminal outside: tmux with a live session whose pane allows it
		 * (`allow-passthrough`), screen inside a screen session (`STY`); never zellij.
		 */
		passthrough: Type.Boolean(),
		/** tmux: the attached client's terminal name (`client_termtype`, else `client_termname`), when tmux said. */
		clientTerm: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
	},
	closed,
);

/** What the host detected about the terminal; the TS detection rules stay the policy. */
export const TerminalCapabilitiesSchema = Type.Object(
	{
		hyperlinks: Type.Boolean(),
		images: Type.Boolean(),
		/** `sixel` draws only with the `extras` setting. */
		imageProtocol: Type.Optional(StringEnum(["kitty", "iterm2", "sixel"] as const)),
		/** Absent outside a multiplexer. */
		multiplexer: Type.Optional(TerminalMultiplexerSchema),
		colorMode: TerminalColorModeSchema,
		kittyPlaceholders: Type.Boolean(),
	},
	closed,
);

/** Private, one-shot editor choices. Application streams and history never carry this frame. */
export const TerminalHostNextStepsSchema = frame("host.nextSteps", {
	sessionId: Type.String({ minLength: 1 }),
	submitId: Type.String({ minLength: 1 }),
	runId: Type.String({ minLength: 1 }),
	messageId: Type.String({ minLength: 1 }),
	steps: NextStepsSchema,
});
export type TerminalHostNextSteps = Static<typeof TerminalHostNextStepsSchema>;

export const TerminalHostMetaSchema = frame("host.meta", {
	nextSteps: Type.Optional(Type.Literal(true)),
	protocol: Type.Literal(TERMINAL_BRIDGE_PROTOCOL_VERSION),
	version: Type.String(),
	cwd: Type.String(),
	home: Type.Optional(Type.String()),
	sessionId: Type.Optional(Type.String()),
	sessionName: Type.Optional(Type.String()),
	sessionFile: Type.Optional(Type.String()),
	theme: TerminalHostThemeSchema,
	settings: TerminalHostSettingsSchema,
	startup: Type.Optional(TerminalStartupSchema),
	/**
	 * The warnings registry (`getWarningRegistry().list()`, resolved entries included): the startup summary counts and
	 * names the active ones. It changes after startup, so a change is a new `host.meta`.
	 */
	warnings: Type.Optional(Type.Array(WarningEntrySchema)),
	/** `KeybindingsManager.getResolvedBindings()`, each value an array of key ids as in `keybindings.json`. */
	keybindings: Type.Record(Type.String(), Type.Array(Type.String())),
	/** `process.platform`. */
	platform: Type.Optional(Type.String()),
	terminal: TerminalCapabilitiesSchema,
});
export type TerminalHostMeta = Static<typeof TerminalHostMetaSchema>;

// ---------------------------------------------------------------------------------------------------------------
// host.footer
// ---------------------------------------------------------------------------------------------------------------

export * from "./terminal-footer.ts";

// ---------------------------------------------------------------------------------------------------------------
// host.commands, host.queue
// ---------------------------------------------------------------------------------------------------------------

export const TerminalSlashCommandSchema = Type.Object(
	{
		/** Without the slash. */
		name: Type.String({ minLength: 1 }),
		aliases: Type.Array(Type.String()),
		description: Type.String(),
		argumentHint: Type.Optional(Type.String()),
		argumentValues: Type.Array(Type.String()),
		argumentKind: Type.Optional(Type.Literal("path")),
		source: StringEnum(["builtin", "extension", "prompt", "skill"] as const),
		/** The menu's scope tag (`u`, `p`, `t:…`); absent for built-in and Octocode's own commands. */
		sourceTag: Type.Optional(Type.String()),
		/**
		 * Skill rows only: the words that point to the skill (`buildSkillVocabulary`, `octocode/ui/skill-words.ts`), its
		 * name parts and declared plain-word triggers; a word typed in the prompt names the skill.
		 */
		triggers: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 64 })),
	},
	closed,
);
export const TerminalHostCommandsSchema = frame("host.commands", { commands: Type.Array(TerminalSlashCommandSchema) });

/**
 * A report block the host keeps writing (`/btw`, `/context`): local to the client, not part of the session. A frame
 * whose `id` the client already shows replaces that block.
 */
export const TerminalReportSchema = frame("report", {
	id: Type.String({ minLength: 1, maxLength: 128 }),
	title: Type.String(),
	markdown: Type.String(),
});

/** One queued message: the session's (steering and follow-up queues) or one the bridge holds (`carried`). */
export const TerminalQueueItemSchema = Type.Object(
	{
		/** The handle `remove_queued`, `move_queued` and the hold and release invokes take; `held-N` for the bridge's own. */
		id: Type.String({ minLength: 1 }),
		mode: QueueModeSchema,
		/** The whole text, not a preview. */
		text: Type.String(),
		imageCount: u32(),
		/** `interactive` | `rpc` | `feature`: a feature queued it rather than the person. */
		source: Type.String(),
		/** Taken out of delivery while the person edits it. */
		held: Type.Optional(Type.Literal(true)),
		/** Held by the bridge over a session switch: it waits for Enter in an empty editor. */
		carried: Type.Boolean(),
	},
	closed,
);

/** The whole queue in delivery order (steering, then follow-ups; the bridge's held lines after the session's of a kind). */
export const TerminalHostQueueSchema = frame("host.queue", {
	items: Type.Array(TerminalQueueItemSchema),
	compacting: Type.Boolean(),
});

/**
 * A liveness beat, sent about once a second while a run is active. It passes through the host's event loop like every
 * frame, so the client that hears nothing for a while knows the host is busy, not that the client froze.
 */
export const TerminalHostTickSchema = frame("host.tick", {});

/** A notification escape built by `registerNotify` (OSC 9, 777 or 99, or BEL, maybe inside a tmux passthrough). */
export const TerminalNotifySchema = frame("notify", { sequence: Type.String({ minLength: 1 }) });

// ---------------------------------------------------------------------------------------------------------------
// host.widgets (structured built-in status widgets rendered natively by the Rust client)
// ---------------------------------------------------------------------------------------------------------------

export const TerminalDeliveryItemSchema = Type.Object(
	{
		label: Type.String(),
		preview: Type.String(),
	},
	closed,
);
export type TerminalDeliveryItem = Static<typeof TerminalDeliveryItemSchema>;

export const TerminalDeliveryWidgetSchema = Type.Object(
	{
		items: Type.Array(TerminalDeliveryItemSchema),
		more: Type.Optional(u32()),
	},
	closed,
);
export type TerminalDeliveryWidget = Static<typeof TerminalDeliveryWidgetSchema>;

export const TerminalAgentRowStateSchema = StringEnum([
	"running",
	"waiting",
	"pending",
	"done",
	"failed",
	"stopped",
] as const);
export type TerminalAgentRowState = Static<typeof TerminalAgentRowStateSchema>;

export const TerminalAgentRowSchema = Type.Object(
	{
		id: Type.String(),
		/** Optional tree prefix (e.g. "├─ ", "└─ "). */
		prefix: Type.Optional(Type.String()),
		name: Type.String(),
		role: Type.Optional(Type.String()),
		/** Compact model:effort badge (e.g. "neon:med", "opus-5-5:med"). */
		model: Type.Optional(Type.String()),
		state: TerminalAgentRowStateSchema,
		/** Short status/goal/activity summary. */
		detail: Type.Optional(Type.String()),
		/** Optional secondary action/note lines (e.g. expanded detail or latest message). */
		sublines: Type.Optional(Type.Array(Type.String())),
		/** Fresh prompt + output tokens spent by this agent, rendered right-aligned with duration. */
		tokens: Type.Optional(u64()),
		/** Estimated USD cost spent by this agent. */
		cost: Type.Optional(Type.Number({ minimum: 0 })),
		/** Epoch ms when the row started running; Rust renders live elapsed duration on its own clock. */
		startedAt: Type.Optional(Type.Number({ minimum: 0 })),
		/** Optional fixed duration in ms for finished rows. */
		durationMs: Type.Optional(Type.Number({ minimum: 0 })),
		/** Whether clicking this row forwards widget.click to the host. */
		clickable: Type.Optional(Type.Boolean()),
		/** Line index reported back via widget.click when clicked. */
		lineIndex: Type.Optional(u32()),
	},
	closed,
);
export type TerminalAgentRow = Static<typeof TerminalAgentRowSchema>;

export const TerminalAgentsWidgetSchema = Type.Object(
	{
		/** Optional header line (e.g. how many agents are active). */
		header: Type.Optional(Type.String()),
		/** The agents' summed tokens and cost, set at the right edge of the header line. */
		totals: Type.Optional(Type.String()),
		rows: Type.Array(TerminalAgentRowSchema),
		/** Number of hidden rows beyond the budget. */
		more: Type.Optional(u32()),
		/** Optional footer summary (e.g. peer sessions). */
		footer: Type.Optional(Type.String()),
	},
	closed,
);
export type TerminalAgentsWidget = Static<typeof TerminalAgentsWidgetSchema>;

/** Structured built-in status widgets (`octocode-agents` below editor, `octocode-queued` delivery above editor). */
export const TerminalHostWidgetsSchema = frame("host.widgets", {
	agents: Type.Optional(Type.Union([TerminalAgentsWidgetSchema, Type.Null()])),
	delivery: Type.Optional(Type.Union([TerminalDeliveryWidgetSchema, Type.Null()])),
});
export type TerminalHostWidgets = Static<typeof TerminalHostWidgetsSchema>;
