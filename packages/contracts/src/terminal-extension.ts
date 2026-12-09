import { Type } from "typebox";
import { u16 } from "./integer-bounds.ts";
import { frame, id } from "./terminal-shared.ts";

/**
 * The frames that carry what a feature draws or reads through the terminal itself: a panel the host renders and the
 * client shows with keyboard focus (`ui.custom`), raw keys for `onTerminalInput`, and the prompt editor's completion
 * and ghost-text hooks. The host renders; the client displays lines and forwards keys.
 */

/** A panel's rows: terminal text with SGR styling, one string per row. */
const lines = Type.Array(Type.String({ maxLength: 20000 }), { maxItems: 2000 });

/** One row of a completion list the host's provider made. */
export const TerminalCompletionItemSchema = Type.Object(
	{
		label: Type.String(),
		/** The text that replaces the completed prefix. */
		insert: Type.String(),
		description: Type.Optional(Type.String()),
		kind: Type.Optional(Type.String()),
	},
	{ additionalProperties: false },
);

export const TerminalPanelOpenSchema = frame("panel.open", {
	id: Type.String({ minLength: 1, maxLength: 128 }),
	title: Type.Optional(Type.String()),
	lines,
});
export const TerminalPanelLinesSchema = frame("panel.lines", {
	id: Type.String({ minLength: 1, maxLength: 128 }),
	lines,
});
export const TerminalPanelCloseSchema = frame("panel.close", { id: Type.String({ minLength: 1, maxLength: 128 }) });
/** Raw keys go to the host as `input.key` while a listener exists. */
export const TerminalInputWatchSchema = frame("input.watch", { on: Type.Boolean() });
/** Which editor hooks the host has: `change` events and Tab completion. */
export const TerminalEditorWatchSchema = frame("editor.watch", {
	change: Type.Boolean(),
	complete: Type.Boolean(),
});
/** Ghost text after the cursor; no `text` clears it. */
export const TerminalEditorSuggestionSchema = frame("editor.suggestion", { text: Type.Optional(Type.String()) });
export const TerminalEditorCompletionsSchema = frame("editor.completions", {
	...id,
	/** The text before the cursor that `insert` replaces. */
	prefix: Type.String(),
	items: Type.Array(TerminalCompletionItemSchema, { maxItems: 200 }),
});

/** Every host → client extension frame. */
export const TerminalExtensionHostFrameSchemas = [
	TerminalPanelOpenSchema,
	TerminalPanelLinesSchema,
	TerminalPanelCloseSchema,
	TerminalInputWatchSchema,
	TerminalEditorWatchSchema,
	TerminalEditorSuggestionSchema,
	TerminalEditorCompletionsSchema,
] as const;

/** Every client → host extension frame; none gets a `response`. */
export const TerminalExtensionClientFrameSchemas = [
	/** One key for panel `id`, as the terminal's byte sequence (`"\r"`, `"\x1b[A"`, `"a"`). */
	frame("panel.key", { id: Type.String({ minLength: 1, maxLength: 128 }), data: Type.String({ maxLength: 64 }) }),
	/** The cells the panel body has; the host renders at that width and answers with `panel.lines`. */
	frame("panel.size", { id: Type.String({ minLength: 1, maxLength: 128 }), width: u16(1), height: u16(1) }),
	/** The terminal's size in cells, on start and whenever it changes: the host renders component widgets at it. */
	frame("terminal.size", { columns: u16(1), rows: u16(1) }),
	/** A left click on line `line` (0-based, in the lines the host sent) of component widget `key`. */
	frame("widget.click", {
		key: Type.String({ minLength: 1, maxLength: 128 }),
		line: Type.Integer({ minimum: 0, maximum: 1000 }),
	}),
	/** A key press while `input.watch` is on. */
	frame("input.key", { data: Type.String({ maxLength: 64 }) }),
	/** The prompt text and the cursor (a UTF-16 index) after a change, while `editor.watch.change` is on. */
	frame("editor.change", { text: Type.String({ maxLength: 64000 }), cursor: Type.Integer({ minimum: 0 }) }),
	/** Tab in the prompt, while `editor.watch.complete` is on; answered by `editor.completions` with the same `id`. */
	frame("editor.complete", { ...id, text: Type.String({ maxLength: 64000 }), cursor: Type.Integer({ minimum: 0 }) }),
] as const;
