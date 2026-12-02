/**
 * Why slash input is not run as a command, for every surface that takes typed lines (the Node editor, the web
 * workspace, the Rust terminal client). A leaf module: it loads no terminal component, so a host without the Node
 * screen can ask it too.
 */

import { getBuiltinCommand } from "../../../core/slash-commands.ts";
import { unknownCommandWarning } from "./command-suggestion.ts";

/** What a refusal's reason is followed by: the same line submitted again goes to the model as a message. */
export const REFUSAL_SEND_HINT = "Enter again sends it as a message.";

/** What the refusal reads: the commands a typed `/name` can run, and the session's command registry. */
export interface SlashRefusalHost {
	getSlashCommands(includeSkills: true): readonly { name: string; description?: string }[];
	readonly session: {
		readonly featureHost: { getCommand(name: string): { argumentWords?: readonly string[] } | undefined };
	};
}

/**
 * The reason a command that declares its first words (`argumentWords`) refuses `args`: undefined when it declares none,
 * when `args` is empty or when the first word is one of them.
 */
function argumentWordRefusal(name: string, args: string, words: readonly string[] | undefined): string | undefined {
	const first = args.trim().split(/\s+/, 1)[0];
	if (!words || !first || words.includes(first.toLowerCase())) return undefined;
	return `/${name} has no "${first}" option; /help ${name} shows its usage.`;
}

/**
 * Why slash input `/name args` is not run as a command: an unknown name, arguments to a built-in that takes none, or a
 * first word a command does not declare (`argumentWords`). Undefined when the input runs.
 */
export function slashRefusal(host: SlashRefusalHost, text: string, name: string, args: string): string | undefined {
	const builtin = getBuiltinCommand(name);
	if (builtin) return args && !builtin.argumentHint ? `/${name} does not take arguments.` : undefined;
	const unknown = unknownCommandWarning(text, name, host.getSlashCommands(true));
	if (unknown) return unknown;
	return argumentWordRefusal(name, args, host.session.featureHost.getCommand(name)?.argumentWords);
}
