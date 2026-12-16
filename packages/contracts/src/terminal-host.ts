import { Type, type Static } from "typebox";
import { ApplicationProviderKindSchema } from "./application-model.ts";
import { StringEnum } from "./schema.ts";
import {
	AppearanceSchema,
	closed,
	frame,
	QueueModeSchema,
	TERMINAL_BRIDGE_PROTOCOL_VERSION,
	TerminalColorModeSchema,
	TerminalPermissionModeSchema,
	TerminalStatusToneSchema,
} from "./terminal-shared.ts";
import { u16, u32, u64 } from "./integer-bounds.ts";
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

export const TerminalHostMetaSchema = frame("host.meta", {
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
		 * Subagents by state: `live` now, `done` and `failed` since the session began, `mergeReady` isolated results waiting on
		 * `refs/octocode/<id>` for `/agents merge`.
		 */
		agents: Type.Optional(Type.Object({ live: u32(), done: u32(), failed: u32(), mergeReady: u32() }, closed)),
		/** Files this session changed, net (a file created and deleted again is not counted), and the lines added and removed. */
		changes: Type.Optional(
			Type.Object({ added: u32(), modified: u32(), deleted: u32(), plus: u64(), minus: u64() }, closed),
		),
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
