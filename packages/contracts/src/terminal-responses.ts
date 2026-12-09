import { Type, type Static, type TSchema } from "typebox";
import { ACTIVITY_TONES } from "./activity-light.ts";
import { ApplicationActivitySchema, ApplicationSnapshotSchema, ApplicationToolSchema } from "./application.ts";
import { ApplicationAssetSchema } from "./content.ts";
import { StringEnum } from "./schema.ts";
import { u64 } from "./terminal-host.ts";
import type { TerminalClientFrameType } from "./terminal-client-frames.ts";
import {
	AppearanceSchema,
	closed,
	frame,
	QueueModeSchema,
	TerminalStatusLinkSchema,
	ThemePairSchema,
} from "./terminal-shared.ts";

/** What `response.data` holds for each client request. */

// ---------------------------------------------------------------------------------------------------------------
// Response data
// ---------------------------------------------------------------------------------------------------------------

/** The views a `submit` outcome opens. */
export const TERMINAL_OPEN_VIEWS = [
	"model",
	"thinking",
	"tree",
	"fork",
	"settings",
	"hotkeys",
	"queue",
	"commands",
	"search",
	"links",
] as const;

const outcome = <K extends string, P extends Record<string, TSchema> = Record<never, TSchema>>(
	kind: K,
	properties: P = {} as P,
) => Type.Object({ kind: Type.Literal(kind), ...properties }, closed);
/** What the host did with a `submit`, and what the client does next. */
export const TerminalSubmitOutcomeSchema = Type.Union([
	/** Sent as a prompt: clear the editor and record the line in history. */
	outcome("sent"),
	/** Queued while streaming. */
	outcome("queued", { mode: QueueModeSchema }),
	/** Held during compaction; `host.queue` shows it. */
	outcome("held"),
	/**
	 * The host ran a command; `message` is an info notice. A notice with the `owner` of the transcript's last row
	 * replaces that row; `link` is drawn after `message`.
	 */
	outcome("ran", {
		command: Type.String(),
		message: Type.Optional(Type.String()),
		owner: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
		link: Type.Optional(TerminalStatusLinkSchema),
	}),
	/** A local report cell, not part of the session; a later `report` frame with the same `id` replaces it. */
	outcome("report", {
		title: Type.String(),
		markdown: Type.String(),
		id: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
	}),
	outcome("open", { view: StringEnum(TERMINAL_OPEN_VIEWS), query: Type.Optional(Type.String()) }),
	/** Copy the last assistant message. */
	outcome("copy"),
	/** Set mouse capture; absent `capture` toggles it. */
	outcome("mouse", { capture: Type.Optional(Type.Boolean()) }),
	/** Replace the editor text. */
	outcome("editor", { text: Type.String() }),
	outcome("exit"),
	/** Keep the text in the editor and show `message` as a warning. */
	outcome("refused", { message: Type.String() }),
]);
export type TerminalSubmitOutcome = Static<typeof TerminalSubmitOutcomeSchema>;

/** `SessionInfo` without `allMessagesText`; dates are ISO strings. */
export const TerminalSessionRowSchema = Type.Object(
	{
		path: Type.String(),
		id: Type.String(),
		cwd: Type.String(),
		name: Type.Optional(Type.String()),
		nameSource: Type.Optional(StringEnum(["auto", "goal"] as const)),
		parentSessionPath: Type.Optional(Type.String()),
		created: Type.String(),
		modified: Type.String(),
		messageCount: u64(),
		firstMessage: Type.String(),
	},
	closed,
);
/** `SessionExtras` (`core/session-picker.ts`). */
export const TerminalSessionExtrasSchema = Type.Object(
	{
		live: Type.Optional(Type.Boolean()),
		activity: Type.Optional(StringEnum(ACTIVITY_TONES)),
		branch: Type.Optional(Type.String()),
		checkout: Type.Optional(Type.String()),
		cost: Type.Optional(Type.String()),
		files: Type.Optional(u64()),
		items: Type.Optional(Type.Array(Type.String())),
		agent: Type.Optional(Type.String()),
		children: Type.Optional(u64()),
		/** With a `sessions.list` `query`: the session's messages match it, not only its name or first message. */
		matchedTranscript: Type.Optional(Type.Literal(true)),
		/** The checkout of the session's folder: `main`, `worktree <name>`, or `(gone)` when the folder is gone. */
		worktree: Type.Optional(Type.String({ maxLength: 200 })),
	},
	closed,
);
export const TerminalSessionListSchema = Type.Object(
	{
		sessions: Type.Array(TerminalSessionRowSchema),
		/** By session id; only for a picker's listing. */
		extras: Type.Optional(Type.Record(Type.String(), TerminalSessionExtrasSchema)),
	},
	closed,
);
/** `SessionRemoval` (`core/session-picker.ts`). */
export const TerminalSessionRemovalSchema = Type.Object(
	{
		removed: Type.Array(Type.String()),
		problems: Type.Array(Type.String()),
		method: Type.Optional(StringEnum(["trash", "unlink"] as const)),
	},
	closed,
);

const SettingValueSchema = Type.Union([Type.Boolean(), Type.Number(), Type.String()]);
/** A row's value; `null` is a setting no file sets, which the client shows as unset and clears by submitting nothing. */
const SettingRowValueSchema = Type.Union([SettingValueSchema, Type.Null()]);
/** The `/settings` rows the bridge builds from `SettingsConfig`. */
export const TerminalSettingsCatalogSchema = Type.Object(
	{
		settings: Type.Array(
			Type.Object(
				{
					key: Type.String({ minLength: 1 }),
					label: Type.String(),
					description: Type.String(),
					/** `json`: a structured value, shown read-only as its JSON text (`value`); `/settings` edits it. */
					kind: StringEnum(["boolean", "enum", "number", "string", "json"] as const),
					value: SettingRowValueSchema,
					/** For `enum`: the values Enter cycles through. */
					values: Type.Optional(Type.Array(SettingValueSchema)),
					section: Type.Optional(Type.String()),
					/** For `number`: the bounds of the setting's schema, and whether it takes whole numbers only. */
					minimum: Type.Optional(Type.Number()),
					maximum: Type.Optional(Type.Number()),
					integer: Type.Optional(Type.Boolean()),
					/** For `string`: the longest value the setting's schema takes. */
					maxLength: Type.Optional(Type.Integer({ minimum: 0 })),
				},
				closed,
			),
		),
	},
	closed,
);

export const TerminalThemeListSchema = Type.Object(
	{
		current: Type.String(),
		/** The light/dark pair the theme setting names (`light/dark`), when it names one. */
		auto: Type.Optional(ThemePairSchema),
		themes: Type.Array(
			Type.Object(
				{ name: Type.String(), path: Type.Optional(Type.String()), appearance: Type.Optional(AppearanceSchema) },
				closed,
			),
		),
	},
	closed,
);

/** `open`: `{}` when the host opened the target; `run` when the client runs a terminal editor in the foreground. */
export const TerminalOpenResultSchema = Type.Object(
	{ run: Type.Optional(Type.Object({ command: Type.String(), args: Type.Array(Type.String()) }, closed)) },
	closed,
);

/** `ApplicationHistory`. */
export const TerminalHistorySchema = Type.Object({
	messages: Type.Array(ApplicationSnapshotSchema.properties.messages.items),
	tools: Type.Array(ApplicationToolSchema),
	before: Type.Optional(Type.String()),
	hasMore: Type.Boolean(),
	activities: Type.Optional(Type.Array(ApplicationActivitySchema)),
	activityBefore: Type.Optional(Type.String()),
	hasMoreActivities: Type.Optional(Type.Boolean()),
});

/** `ApplicationAssetPayload`. */
export const TerminalAssetPayloadSchema = Type.Object({
	asset: ApplicationAssetSchema,
	encoding: StringEnum(["base64", "utf8"] as const),
	data: Type.String(),
});

/**
 * One node of `get_tree` as the client takes it: a session entry (its kinds vary, so the entry is open beyond `id`
 * and `type`) with its label and the index of its `parent` in `nodes`, which always comes earlier (`null` for a root).
 */
export const TerminalTreeNodeSchema = Type.Object(
	{
		entry: Type.Object({ id: Type.String(), type: Type.String() }, { additionalProperties: true }),
		label: Type.Optional(Type.String()),
		labelTimestamp: Type.Optional(Type.String()),
		parent: Type.Union([Type.Integer({ minimum: 0 }), Type.Null()]),
	},
	{ additionalProperties: true },
);

/** `get_tree` for the terminal client: `rpc` carries the session tree flat, in preorder, never nested. */
export const TerminalTreeDataSchema = Type.Object(
	{
		nodes: Type.Array(TerminalTreeNodeSchema),
		leafId: Type.Optional(Type.Union([Type.String(), Type.Null()])),
	},
	{ additionalProperties: true },
);
export type TerminalTreeData = Static<typeof TerminalTreeDataSchema>;

const EmptySchema = Type.Object({}, closed);

/**
 * What the `stopActiveWork` invoke answers: the queued messages the Stop withdrew (guidance first, then follow-ups),
 * as the `abort` command's receipt carries them, for the client to restore to its editor.
 */
export const TerminalStopActiveWorkAnswerSchema = Type.Object({ withdrawn: Type.Array(Type.String()) }, closed);
export type TerminalStopActiveWorkAnswer = Static<typeof TerminalStopActiveWorkAnswerSchema>;

/** `response.data` for each client frame type that gets a response; `rpc` and `invoke` carry what the host returned. */
export const TerminalResponseDataSchemas = {
	submit: TerminalSubmitOutcomeSchema,
	/** `ApplicationReceipt`; `withdrawn` texts go back to the editor. */
	app: ApplicationSnapshotSchema.properties.receipts.items,
	rpc: Type.Unknown(),
	invoke: Type.Unknown(),
	history: TerminalHistorySchema,
	"asset.read": TerminalAssetPayloadSchema,
	"sessions.list": TerminalSessionListSchema,
	"sessions.remove": TerminalSessionRemovalSchema,
	"sessions.rename": TerminalSessionRowSchema,
	"settings.list": TerminalSettingsCatalogSchema,
	"settings.set": EmptySchema,
	"themes.list": TerminalThemeListSchema,
	"theme.set": EmptySchema,
	open: TerminalOpenResultSchema,
	"permission.cycle": Type.Object({ changed: Type.Boolean() }, closed),
} as const satisfies Partial<Record<TerminalClientFrameType, TSchema>>;
export type TerminalRequestType = keyof typeof TerminalResponseDataSchemas;
export type TerminalResponseData<T extends TerminalRequestType> = Static<(typeof TerminalResponseDataSchemas)[T]>;

/** The one reply to a client frame that carries an `id`; `data` is per request (`TerminalResponseDataSchemas`). */
export const TerminalResponseSchema = Type.Union([
	frame("response", { id: Type.String(), ok: Type.Literal(true), data: Type.Optional(Type.Unknown()) }),
	frame("response", { id: Type.String(), ok: Type.Literal(false), error: Type.String() }),
]);
export type TerminalResponse = Static<typeof TerminalResponseSchema>;
