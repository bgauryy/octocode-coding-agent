import { Type, type Static, type TSchema } from "typebox";
import {
	ApplicationThinkingLevelSchema,
	applicationCommandIdentity,
	SetModelCommandSchema,
	SetThinkingCommandSchema,
} from "./application-model.ts";
import { ReplySchema } from "./question.ts";
import { TerminalExtensionClientFrameSchemas } from "./terminal-extension.ts";
import { StringEnum } from "./schema.ts";
import {
	AppearanceSchema,
	closed,
	frame,
	id,
	QueueModeSchema,
	SessionScopeSchema,
	SettingsScopeSchema,
	TERMINAL_BRIDGE_PROTOCOL_VERSION,
	TERMINAL_CLIENT_NAME,
	ThemePairSchema,
} from "./terminal-shared.ts";

/** Every client → host frame: intents only; the host validates each against these schemas. */

// ---------------------------------------------------------------------------------------------------------------
// Client → host
// ---------------------------------------------------------------------------------------------------------------

const HexColorSchema = Type.String({ pattern: "^#[0-9a-fA-F]{6}$" });

/**
 * The terminal's own colours as its probe read them (`#rrggbb`): the default foreground and background (OSC 10/11) and,
 * when all sixteen answered, the palette (OSC 4). The host builds the system theme from them (`setTerminalColors`),
 * since it cannot ask a terminal the client owns.
 */
export const TerminalColorsSchema = Type.Object(
	{
		foreground: Type.Optional(HexColorSchema),
		background: Type.Optional(HexColorSchema),
		palette: Type.Optional(Type.Array(HexColorSchema, { minItems: 16, maxItems: 16 })),
	},
	closed,
);
export type TerminalColors = Static<typeof TerminalColorsSchema>;

export const TerminalHelloSchema = frame("hello", {
	protocol: Type.Literal(TERMINAL_BRIDGE_PROTOCOL_VERSION),
	client: Type.Literal(TERMINAL_CLIENT_NAME),
	/** What the client's probes found before input started: the appearance (`unknown` on a timeout) and the colours. */
	terminal: Type.Optional(
		Type.Object(
			{
				appearance: StringEnum(["dark", "light", "unknown"] as const),
				colors: Type.Optional(TerminalColorsSchema),
			},
			closed,
		),
	),
});
export type TerminalHello = Static<typeof TerminalHelloSchema>;

/** The only application commands the client sends; typed input goes through `submit`. */
export const TerminalAppCommandSchema = Type.Union([
	Type.Object(
		{ ...applicationCommandIdentity, action: Type.Literal("abort"), runId: Type.String({ minLength: 1 }) },
		closed,
	),
	SetModelCommandSchema,
	SetThinkingCommandSchema,
]);

/** The RPC commands the bridge runs for the client (`RpcCommand` types); every other type is refused. */
export const TERMINAL_RPC_COMMANDS = [
	"remove_queued",
	"move_queued",
	"clear_queue",
	"get_tree",
	"get_fork_messages",
	"fork",
	"set_thinking_level",
	"cycle_thinking_level",
	"get_available_thinking_levels",
	"abort_retry",
	"abort_bash",
] as const;
const rpc = <
	T extends (typeof TERMINAL_RPC_COMMANDS)[number],
	P extends Record<string, TSchema> = Record<never, TSchema>,
>(
	type: T,
	properties: P = {} as P,
) => frame(type, properties);
/** An allowlisted `RpcCommand` without its `id` (the frame's `id` is the command's). */
export const TerminalRpcCommandSchema = Type.Union([
	rpc("remove_queued", { queueId: Type.String() }),
	rpc("move_queued", { queueId: Type.String(), direction: StringEnum(["up", "down"] as const) }),
	rpc("clear_queue"),
	rpc("get_tree"),
	rpc("get_fork_messages"),
	rpc("fork", { entryId: Type.String() }),
	rpc("set_thinking_level", { level: ApplicationThinkingLevelSchema }),
	rpc("cycle_thinking_level"),
	rpc("get_available_thinking_levels"),
	rpc("abort_retry"),
	rpc("abort_bash"),
]);
export type TerminalRpcCommand = Static<typeof TerminalRpcCommandSchema>;

/** The session operations the bridge invokes for the client (`APPLICATION_OPERATIONS` names); others are refused. */
export const TERMINAL_INVOKE_OPERATIONS = [
	"navigateTree",
	"abortCompaction",
	"stopActiveWork",
	"holdQueuedInput",
	"releaseQueuedInput",
	"setQueuedInputMode",
	"cycleModel",
	"setEntryLabel",
] as const;

const typedText = Type.String({ maxLength: 64000 });
/** `navigateTree`'s options (`NavigateTreeOptions`): summarize the branch left, with what instructions, under what label. */
const NavigateTreeOptionsSchema = Type.Object(
	{
		summarize: Type.Optional(Type.Boolean()),
		customInstructions: Type.Optional(typedText),
		replaceInstructions: Type.Optional(Type.Boolean()),
		label: Type.Optional(Type.String()),
	},
	closed,
);
const entryId = Type.String({ minLength: 1 });
/**
 * The arguments of each `invoke` operation, as its session method takes them. `parseTerminalClientFrame` checks them
 * with the frame, so no value of another shape reaches the session.
 */
export const TerminalInvokeArgsSchemas = {
	navigateTree: Type.Union([Type.Tuple([entryId]), Type.Tuple([entryId, NavigateTreeOptionsSchema])]),
	abortCompaction: Type.Tuple([]),
	stopActiveWork: Type.Tuple([]),
	holdQueuedInput: Type.Tuple([entryId]),
	/** The queued message's id and, when it was edited, its new text. */
	releaseQueuedInput: Type.Union([Type.Tuple([entryId]), Type.Tuple([entryId, typedText])]),
	/** The queued message's id and the kind it moves to (last among that kind). */
	setQueuedInputMode: Type.Tuple([entryId, QueueModeSchema]),
	/** The next model (ctrl+p), or the previous one; forward without a direction. */
	cycleModel: Type.Union([Type.Tuple([]), Type.Tuple([StringEnum(["forward", "backward"] as const)])]),
	/** A tree entry's id and its new label; `null` clears it. */
	setEntryLabel: Type.Tuple([entryId, Type.Union([Type.String({ minLength: 1, maxLength: 200 }), Type.Null()])]),
} as const satisfies Record<(typeof TERMINAL_INVOKE_OPERATIONS)[number], TSchema>;

const uiResponse = { type: Type.Literal("extension_ui_response"), id: Type.String({ minLength: 1 }) };
/** `RpcExtensionUIResponse` plus a page's row `key`, a session picker's `action`, and terminal diagnostic `lines`. */
export const TerminalUiResponseSchema = Type.Union([
	Type.Object(
		{
			...uiResponse,
			value: Type.String(),
			key: Type.Optional(Type.String()),
			action: Type.Optional(Type.String()),
			lines: Type.Optional(Type.Array(Type.String())),
		},
		closed,
	),
	Type.Object({ ...uiResponse, confirmed: Type.Boolean() }, closed),
	Type.Object({ ...uiResponse, replies: Type.Array(ReplySchema) }, closed),
	Type.Object({ ...uiResponse, cancelled: Type.Literal(true) }, closed),
]);
export type TerminalUiResponse = Static<typeof TerminalUiResponseSchema>;

/** Every client → host frame. */
export const TerminalClientFrameSchema = Type.Union([
	TerminalHelloSchema,
	/** A typed line (a prompt, a `/` command or a `!` command); answered with a `TerminalSubmitOutcome`. */
	frame("submit", {
		/** Echo only after host.meta advertised support for this terminal. */
		nextSteps: Type.Optional(Type.Literal(true)),
		...id,
		text: Type.String({ maxLength: 64000 }),
		intent: StringEnum(["send", "followUp"] as const),
	}),
	/** `command.id` equals the frame's `id`; answered with the `ApplicationReceipt`. */
	frame("app", { ...id, command: TerminalAppCommandSchema }),
	frame("rpc", { ...id, command: TerminalRpcCommandSchema }),
	frame("invoke", { ...id, op: StringEnum(TERMINAL_INVOKE_OPERATIONS), args: Type.Array(Type.Unknown()) }),
	/** No response frame. */
	frame("ui.response", { response: TerminalUiResponseSchema }),
	/** Holds the countdown of dialog `id`; no response frame. */
	frame("ui.hold", { ...id }),
	frame("history", {
		...id,
		before: Type.Optional(Type.String()),
		activityBefore: Type.Optional(Type.String()),
		limit: Type.Optional(Type.Integer({ minimum: 1 })),
	}),
	frame("asset.read", { ...id, assetId: Type.String({ minLength: 1 }) }),
	frame("sessions.list", {
		...id,
		/** An open `pickSession` request id: the rows come from that picker's ports. */
		picker: Type.Optional(Type.String({ minLength: 1 })),
		scope: Type.Optional(SessionScopeSchema),
		all: Type.Optional(Type.Literal(true)),
		/** With `picker`: the picker's search text; rows whose messages match it carry `extras[id].matchedTranscript`. */
		query: Type.Optional(Type.String({ maxLength: 1000 })),
	}),
	frame("sessions.remove", {
		...id,
		picker: Type.String({ minLength: 1 }),
		paths: Type.Array(Type.String({ minLength: 1 }), { minItems: 1 }),
	}),
	/** Names one session the open `pickSession` request `picker` listed; answered with the renamed row. */
	frame("sessions.rename", {
		...id,
		picker: Type.String({ minLength: 1 }),
		path: Type.String({ minLength: 1 }),
		name: Type.String({ minLength: 1, maxLength: 1000 }),
	}),
	/** The rows as `scope` holds them (the user's settings without one). */
	frame("settings.list", { ...id, scope: Type.Optional(SettingsScopeSchema) }),
	/** Writes `key` at `scope` (the user's settings without one). */
	frame("settings.set", {
		...id,
		key: Type.String({ minLength: 1 }),
		value: Type.Unknown(),
		scope: Type.Optional(SettingsScopeSchema),
	}),
	frame("themes.list", { ...id }),
	/**
	 * Applies theme `name`; `preview` without saving it. With `auto` the setting saved is that light/dark pair, and
	 * `name` is the pair's theme for the terminal's appearance.
	 */
	frame("theme.set", {
		...id,
		name: Type.String({ minLength: 1 }),
		preview: Type.Optional(Type.Literal(true)),
		auto: Type.Optional(ThemePairSchema),
	}),
	/** A link or file the user clicked: an `https:`, `http:` or `mailto:` URL, or `file:///abs/path#L12` (`:col`). */
	frame("open", { ...id, target: Type.String({ minLength: 1 }) }),
	/** Shift+Tab: step the permission mode; answered with `{changed}`. */
	frame("permission.cycle", { ...id }),
	/** No response frame. */
	frame("focus", { focused: Type.Boolean() }),
	/** Keys arrived (at most once per second); no response frame. */
	frame("keypress-activity", {}),
	/** A re-probe on focus-in found another appearance or other colours; no response frame. */
	frame("terminal.appearance", { appearance: AppearanceSchema, colors: Type.Optional(TerminalColorsSchema) }),
	/** The client lost track of the stream; no response frame. */
	frame("resync", { reason: Type.String() }),
	...TerminalExtensionClientFrameSchemas,
]);
export type TerminalClientFrame = Static<typeof TerminalClientFrameSchema>;
export type TerminalClientFrameType = TerminalClientFrame["type"];
/** A client frame of one type. */
export type TerminalClientFrameOf<T extends TerminalClientFrameType> = Extract<TerminalClientFrame, { type: T }>;
