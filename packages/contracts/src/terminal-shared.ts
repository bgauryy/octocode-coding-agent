import { Type, type TSchema } from "typebox";
import { StringEnum } from "./schema.ts";

/** Values and helpers the `terminal-client` modules share; `terminal-client.ts` re-exports the public ones. */

/** `hello.protocol` and `host.meta.protocol`: both sides switch together; the host refuses any other value. */
export const TERMINAL_BRIDGE_PROTOCOL_VERSION = 2 as const;
/** `hello.client`. */
export const TERMINAL_CLIENT_NAME = "octocode-tui" as const;

export const closed = { additionalProperties: false } as const;
/** A client request id; the host answers each with exactly one `response`. */
const requestId = Type.String({ minLength: 1, maxLength: 128 });
export const id = { id: requestId };
export const frame = <T extends string, P extends Record<string, TSchema>>(type: T, properties: P) =>
	Type.Object({ type: Type.Literal(type), ...properties }, closed);

// ---------------------------------------------------------------------------------------------------------------
// Shared values
// ---------------------------------------------------------------------------------------------------------------

export const AppearanceSchema = StringEnum(["dark", "light"] as const);
export const TerminalColorModeSchema = StringEnum(["none", "16color", "256color", "truecolor"] as const);
export const TerminalPermissionModeSchema = StringEnum(["manual", "workspace", "full", "bypass"] as const);
export const TerminalStatusToneSchema = StringEnum(["accent", "muted", "dim", "success", "warning", "error"] as const);
export const SessionScopeSchema = StringEnum(["current", "all"] as const);
export const QueueModeSchema = StringEnum(["steer", "followUp"] as const);
/** Which settings file `/settings` reads and writes: the user's, or this folder's (a trusted folder only). */
export const SettingsScopeSchema = StringEnum(["global", "project"] as const);
/** The light/dark pair a theme setting names (`parseAutoThemeSetting`). */
export const ThemePairSchema = Type.Object(
	{ lightTheme: Type.String({ minLength: 1 }), darkTheme: Type.String({ minLength: 1 }) },
	closed,
);
/**
 * A link in a notice (`StatusLink`): drawn as an OSC 8 hyperlink after the text, `label` shown instead of the URL. Only
 * an http(s) URL without spaces or controls is a link.
 */
export const TerminalStatusLinkSchema = Type.Object(
	{
		url: Type.String({ maxLength: 2048, pattern: "^https?://[^\\s\\x00-\\x1f\\x7f-\\x9f]+$" }),
		label: Type.Optional(Type.String({ maxLength: 512 })),
	},
	closed,
);
