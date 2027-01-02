import { Type, type Static, type TSchema } from "typebox";
import { Compile } from "typebox/compile";
import { Value } from "typebox/value";
import { ApplicationFrameSchema } from "./application.ts";
import {
	TERMINAL_RPC_COMMANDS,
	type TerminalClientFrame,
	TerminalClientFrameSchema,
	TerminalInvokeArgsSchemas,
} from "./terminal-client-frames.ts";
import {
	TerminalHostCommandsSchema,
	TerminalHostFooterSchema,
	TerminalHostMetaSchema,
	TerminalHostNextStepsSchema,
	TerminalHostQueueSchema,
	TerminalHostTickSchema,
	TerminalHostWidgetsSchema,
	TerminalNotifySchema,
	TerminalReportSchema,
} from "./terminal-host.ts";
import { TerminalExtensionHostFrameSchemas } from "./terminal-extension.ts";
import { TerminalResponseSchema } from "./terminal-responses.ts";
import { TerminalUiDismissSchema, TerminalUiRequestFrameSchema } from "./terminal-ui-request.ts";

/**
 * The frames between the Rust terminal client (`crates/octocode-tui`) and its TypeScript host (the bridge in
 * `coding-agent/src/modes/rust-tui/`): one JSON object per line over the inherited fd 3. The host forwards the
 * application stream (`ApplicationFrameSchema`) unchanged and adds the bridge frames; the client sends intents only.
 * These schemas are the contract; the Rust types mirror them and fixtures generated from them keep both equal.
 */

export * from "./terminal-activity.ts";
export * from "./terminal-client-frames.ts";
export * from "./terminal-extension.ts";
export * from "./terminal-host.ts";
export * from "./terminal-responses.ts";
export * from "./terminal-ui-request.ts";
export {
	TERMINAL_BRIDGE_PROTOCOL_VERSION,
	TERMINAL_CLIENT_NAME,
	TerminalColorModeSchema,
	TerminalPermissionModeSchema,
	TerminalStatusLinkSchema,
	TerminalStatusToneSchema,
} from "./terminal-shared.ts";

/** Every host → client frame: the application stream, unchanged, and the bridge frames. */
export const TerminalHostFrameSchema = Type.Union([
	ApplicationFrameSchema,
	TerminalHostMetaSchema,
	TerminalHostNextStepsSchema,
	TerminalHostFooterSchema,
	TerminalHostCommandsSchema,
	TerminalHostQueueSchema,
	TerminalHostTickSchema,
	TerminalHostWidgetsSchema,
	TerminalUiRequestFrameSchema,
	TerminalUiDismissSchema,
	TerminalNotifySchema,
	TerminalReportSchema,
	TerminalResponseSchema,
	...TerminalExtensionHostFrameSchemas,
]);
export type TerminalHostFrame = Static<typeof TerminalHostFrameSchema>;

// ---------------------------------------------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------------------------------------------

let compiledClientFrame: ReturnType<typeof Compile> | undefined;
let compiledHostFrame: ReturnType<typeof Compile> | undefined;
const compiledInvokeArgs = new Map<string, ReturnType<typeof Compile>>();

const terminalClientFrameChecker = () => (compiledClientFrame ??= Compile(TerminalClientFrameSchema));
const terminalHostFrameChecker = () => (compiledHostFrame ??= Compile(TerminalHostFrameSchema));
function invokeArgsChecker(op: keyof typeof TerminalInvokeArgsSchemas): ReturnType<typeof Compile> {
	let checker = compiledInvokeArgs.get(op);
	if (!checker) {
		checker = Compile(TerminalInvokeArgsSchemas[op] as TSchema);
		compiledInvokeArgs.set(op, checker);
	}
	return checker;
}

/** `value` as a client frame, or undefined when it breaks the contract; an `invoke` is checked with its op's arguments. */
export function parseTerminalClientFrame(value: unknown): TerminalClientFrame | undefined {
	if (!terminalClientFrameChecker().Check(value)) return undefined;
	const frame = value as TerminalClientFrame;
	if (frame.type === "invoke" && !invokeArgsChecker(frame.op).Check(frame.args)) return undefined;
	return frame;
}

export function parseTerminalHostFrame(value: unknown): TerminalHostFrame | undefined {
	return terminalHostFrameChecker().Check(value) ? (value as TerminalHostFrame) : undefined;
}

/** What a client uses instead of each RPC command the terminal client may not send (WIRE.md §5.2). */
const RPC_REFUSALS: Readonly<Record<string, string>> = {
	prompt: "send typed input with submit",
	steer: "send typed input with submit",
	follow_up: "send typed input with submit",
	bash: "send ! commands with submit",
	abort: "use app abort",
	set_model: "use app setModel",
	plan: "use /plan",
	get_state: "the state is in host.meta",
	set_steering_mode: "use settings.set",
	set_follow_up_mode: "use settings.set",
	set_auto_retry: "use settings.set",
	persist_session: "the host saves the session",
	export_html: "use /export",
	switch_session: "use /resume",
	delete_sessions: "use sessions.remove, after the picker's confirmation",
	purge: "use /purge, which asks first",
	get_messages: "the transcript comes redacted through the application stream",
	get_entries: "the transcript comes redacted through the application stream",
	get_last_assistant_text: "the transcript comes redacted through the application stream",
	get_commands: "the commands are in host.commands",
	new_session: "use /new",
	compact: "use /compact",
	clone: "use /clone",
	set_session_name: "use /rename",
};

/** The reason an `rpc` frame names a command outside the allowlist, or undefined when it does not. */
function refusedRpc(value: object): string | undefined {
	if ((value as { type?: unknown }).type !== "rpc") return undefined;
	const command = (value as { command?: { type?: unknown } }).command?.type;
	if (typeof command !== "string" || (TERMINAL_RPC_COMMANDS as readonly string[]).includes(command)) return undefined;
	const reason = RPC_REFUSALS[command];
	return `RPC ${command} is not available to the terminal client${reason ? `: ${reason}` : ""}`;
}

/** Why `value` is not a valid client frame, one line naming the first offending field; undefined when it is valid. */
export function describeTerminalClientFrameError(value: unknown): string | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return "expected a JSON object";
	const type = (value as { type?: unknown }).type;
	if (typeof type !== "string") return 'field "type" is required and must be a string';
	const refused = refusedRpc(value);
	if (refused) return refused;
	const schema = TerminalClientFrameSchema.anyOf.find((member) => member.properties.type.const === type);
	if (!schema) return `Unknown frame type ${type}`;
	const [error] = Value.Errors(schema, value);
	if (error) {
		const field = error.instancePath.replace(/^\//, "").replaceAll("/", ".") || "(root)";
		return `Invalid "${type}" frame: field "${field}" ${error.message}`;
	}
	const frame = value as TerminalClientFrame;
	if (frame.type === "invoke" && !invokeArgsChecker(frame.op).Check(frame.args))
		return `Invalid "invoke" frame: field "args" does not fit the arguments of ${frame.op}`;
	return undefined;
}
