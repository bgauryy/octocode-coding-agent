import { Type, type Static, type TSchema } from "typebox";
import { QuestionSchema } from "./question.ts";
import { StringEnum } from "./schema.ts";
import { u32, u64 } from "./terminal-host.ts";
import { TERMINAL_OPEN_VIEWS } from "./terminal-responses.ts";
import { closed, frame, SessionScopeSchema, TerminalStatusLinkSchema } from "./terminal-shared.ts";

/** `ui.request` (a dialog or a fire-and-forget UI call the host's features made) and `ui.dismiss`. */

// ---------------------------------------------------------------------------------------------------------------
// ui.request, ui.dismiss
// ---------------------------------------------------------------------------------------------------------------

/** `PermissionPrompt` (`core/features/types/ui.ts`). */
export const TerminalPermissionPromptSchema = Type.Object(
	{
		toolCallId: Type.Optional(Type.String()),
		toolName: Type.Optional(Type.String()),
		action: Type.Optional(Type.String()),
		targets: Type.Array(Type.String()),
		allowOnce: Type.String(),
		rejectOnce: Type.String(),
	},
	closed,
);

/** `AskView` (`core/features/types/ui.ts`): the card a terminal draws for a question. */
export const TerminalAskViewSchema = Type.Object(
	{
		question: Type.String(),
		meta: Type.Optional(Type.Array(Type.String())),
		body: Type.Optional(
			Type.Object(
				{
					text: Type.String(),
					label: Type.Optional(Type.String()),
					previewLines: Type.Optional(u32()),
					collapsible: Type.Optional(Type.Boolean()),
				},
				closed,
			),
		),
		notes: Type.Optional(
			Type.Array(Type.Object({ text: Type.String(), tone: StringEnum(["muted", "warning"] as const) }, closed)),
		),
		options: Type.Array(
			Type.Object(
				{
					label: Type.String(),
					description: Type.Optional(Type.String()),
					recommended: Type.Optional(Type.Boolean()),
					tone: Type.Optional(Type.Literal("danger")),
				},
				closed,
			),
		),
		writeIn: Type.Optional(
			Type.Union([
				Type.Object({ label: Type.String(), title: Type.String(), placeholder: Type.Optional(Type.String()) }, closed),
				Type.Literal(false),
			]),
		),
		multiSelect: Type.Optional(Type.Boolean()),
		timeoutSeconds: Type.Optional(u32()),
	},
	closed,
);

/** A trust answer: the row values of the folder-trust prompt. */
export const TERMINAL_TRUST_CHOICES = ["folder", "parent", "grandparent", "refuse", "not-now"] as const;
/** What a page row's badge legend may name (`BadgeState`). */
const BadgeStateSchema = StringEnum(["ready", "attention", "broken", "off"] as const);
/** What Enter does on a page (`EnterVerb`). */
const EnterVerbSchema = StringEnum([
	"open",
	"run",
	"select",
	"toggle",
	"inspect",
	"edit",
	"confirm",
	"review",
	"submit",
	"close",
] as const);
/** `RankedHint`: `[key, verb]` or `[key, verb, rank]`. */
export const TerminalPageHintSchema = Type.Union([
	Type.Tuple([Type.String(), Type.String()]),
	Type.Tuple([Type.String(), Type.String(), Type.Number()]),
]);

const uiRequest = <M extends string, P extends Record<string, TSchema>>(method: M, properties: P) =>
	Type.Object(
		{
			type: Type.Literal("extension_ui_request"),
			id: Type.String({ minLength: 1 }),
			method: Type.Literal(method),
			...properties,
		},
		closed,
	);
/** Milliseconds until the host closes the dialog with its default. */
const timeout = Type.Optional(u64());

/**
 * `RpcExtensionUIRequest` (`modes/rpc/rpc-types.ts`) plus the methods only the terminal client is sent. Dialog methods
 * (`select`, `confirm`, `input`, `editor`, `ask`, `trust`, `pickSession`, `page`) are answered by `ui.response`; the
 * rest are fire-and-forget.
 */
export const TerminalUiRequestSchema = Type.Union([
	uiRequest("select", {
		title: Type.String(),
		options: Type.Array(Type.String()),
		timeout,
		permission: Type.Optional(TerminalPermissionPromptSchema),
		approval: Type.Optional(Type.Boolean()),
		ask: Type.Optional(TerminalAskViewSchema),
	}),
	uiRequest("confirm", { title: Type.String(), message: Type.String(), timeout }),
	uiRequest("input", {
		title: Type.String(),
		placeholder: Type.Optional(Type.String()),
		/** Hides what is typed (an API key or a sign-in code). */
		secret: Type.Optional(Type.Boolean()),
		timeout,
	}),
	uiRequest("editor", { title: Type.String(), prefill: Type.Optional(Type.String()), timeout }),
	uiRequest("ask", {
		questions: Type.Array(QuestionSchema, { minItems: 1 }),
		approval: Type.Optional(Type.Boolean()),
		/** A subagent's permission header; never shown. */
		header: Type.Optional(Type.String()),
		timeout,
	}),
	uiRequest("notify", {
		message: Type.String(),
		notifyType: Type.Optional(StringEnum(["info", "warning", "error"] as const)),
		/** Who said it: a notice with the owner of the transcript's last row replaces that row instead of adding one. */
		owner: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
		/** A link drawn after `message`. */
		link: Type.Optional(TerminalStatusLinkSchema),
	}),
	uiRequest("setWidget", {
		widgetKey: Type.String(),
		/** Absent removes the widget. */
		widgetLines: Type.Optional(Type.Array(Type.String())),
		widgetPlacement: Type.Optional(StringEnum(["aboveEditor", "belowEditor"] as const)),
	}),
	uiRequest("setTitle", { title: Type.String() }),
	/**
	 * `prepend`: `text` goes ahead of the draft, blank parts dropped and the rest joined by a blank line
	 * (`prependToEditorDraft`), so what was typed meanwhile stays; without it `text` replaces the draft.
	 */
	uiRequest("set_editor_text", { text: Type.String(), prepend: Type.Optional(Type.Literal(true)) }),
	/** Opens one of the client's own views, as a submit's `open` outcome does (`/model` search seeded by `query`). */
	uiRequest("open_view", { view: StringEnum(TERMINAL_OPEN_VIEWS), query: Type.Optional(Type.String()) }),
	/**
	 * Runs a terminal program (a terminal editor) in the foreground: the client hands the terminal back, runs it with
	 * `args`, waits for it to exit and restores its screen. Fire-and-forget; a program that cannot start shows a notice.
	 */
	uiRequest("run_foreground", { command: Type.String({ minLength: 1 }), args: Type.Array(Type.String()) }),
	/** Absent `message` restores the default working text. */
	uiRequest("setWorkingMessage", { message: Type.Optional(Type.String()) }),
	/** No fields restores the default spinner; `frames: []` hides the indicator. */
	uiRequest("setWorkingIndicator", {
		frames: Type.Optional(Type.Array(Type.String())),
		intervalMs: Type.Optional(u64(1)),
	}),
	/** The folder-trust prompt: `Not now` first and selected; Enter is inert for `armDelayMs`. */
	uiRequest("trust", {
		title: Type.String(),
		subject: Type.String(),
		body: Type.Array(Type.String()),
		detail: Type.String(),
		footnote: Type.Optional(Type.String()),
		rows: Type.Array(
			Type.Object(
				{ label: Type.String(), note: Type.Optional(Type.String()), value: StringEnum(TERMINAL_TRUST_CHOICES) },
				closed,
			),
			{ minItems: 3, maxItems: 5 },
		),
		armDelayMs: u64(),
	}),
	/**
	 * A list whose cursor previews each row as a theme: a move sends `theme.set{name: value, preview: true}`, Enter
	 * answers the row's `value`, Esc cancels (the host then drops the preview). First-time setup asks it before a session.
	 */
	uiRequest("themeSelect", {
		title: Type.String(),
		body: Type.Optional(Type.Array(Type.String())),
		rows: Type.Array(
			Type.Object(
				{ label: Type.String(), note: Type.Optional(Type.String()), value: Type.String({ minLength: 1 }) },
				closed,
			),
			{ minItems: 1 },
		),
	}),
	/** The session picker; its rows come through `sessions.list{picker}`. */
	uiRequest("pickSession", {
		initialScope: SessionScopeSchema,
		initialQuery: Type.Optional(Type.String()),
		onlySessions: Type.Optional(Type.Array(Type.String())),
		/** The labels of the host's session actions. */
		actions: Type.Array(Type.String()),
	}),
	/** A native command page (`ManagePageOptions` without its callbacks). */
	uiRequest("page", {
		title: Type.String(),
		notes: Type.Optional(Type.Array(Type.String())),
		alerts: Type.Optional(Type.Array(Type.String())),
		facts: Type.Optional(Type.Array(Type.Object({ label: Type.String(), value: Type.String() }, closed))),
		sections: Type.Array(
			Type.Object(
				{
					heading: Type.String(),
					rows: Type.Array(
						Type.Object(
							{
								id: Type.String(),
								name: Type.String(),
								detail: Type.Optional(Type.String()),
								badge: Type.Optional(Type.String()),
								tone: Type.Optional(StringEnum(["accent", "running", "success", "muted", "warning", "error"] as const)),
								keys: Type.Optional(Type.Record(Type.String(), Type.String())),
							},
							closed,
						),
					),
					empty: Type.Optional(Type.String()),
				},
				closed,
			),
		),
		hints: Type.Optional(Type.Array(TerminalPageHintSchema)),
		nested: Type.Optional(Type.Boolean()),
		enter: Type.Optional(EnterVerbSchema),
		legend: Type.Optional(Type.Array(BadgeStateSchema)),
		initialId: Type.Optional(Type.String()),
		keys: Type.Optional(Type.Array(Type.String())),
		/** Keys that close the page and are typed into the prompt editor, whose draft stays. */
		leaveOn: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 1 }))),
	}),
	/** Asks the client for its live renderer self-check diagnostic lines; answered via `ui.response` with `lines`. */
	uiRequest("terminal_diagnostics", {}),
]);
export type TerminalUiRequest = Static<typeof TerminalUiRequestSchema>;
/** The `ui.request` methods the client answers with `ui.response`. */
export const TERMINAL_DIALOG_METHODS = [
	"select",
	"confirm",
	"input",
	"editor",
	"ask",
	"trust",
	"themeSelect",
	"pickSession",
	"page",
] as const satisfies readonly TerminalUiRequest["method"][];

export const TerminalUiRequestFrameSchema = frame("ui.request", { request: TerminalUiRequestSchema });
export const TerminalUiDismissSchema = frame("ui.dismiss", { id: Type.String({ minLength: 1 }) });
