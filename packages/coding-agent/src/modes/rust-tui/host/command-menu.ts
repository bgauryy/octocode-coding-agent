/**
 * What the `/` menu and the /help picker list, in which order, and the usage /help shows for one command.
 */

import { type SlashCommand } from "@octocodeai/octocode-tui";
import {
	BUILTIN_SLASH_COMMANDS,
	COMMAND_ALIASES,
	MENU_HIDDEN_COMMANDS,
	SLASH_MENU_ORDER,
} from "../../../core/slash-commands.ts";

/** Every name the menu lists only on another command's row, with that command: Claude Code aliases and hidden builtins. */
export const MENU_ALIASES: ReadonlyMap<string, string> = new Map([
	...COMMAND_ALIASES,
	...MENU_HIDDEN_COMMANDS,
	...BUILTIN_SLASH_COMMANDS.flatMap((command) =>
		command.menuAliasOf ? [[command.name, command.menuAliasOf] as const] : [],
	),
]);

/** The other names that run command `name`. */
export const menuAliasesOf = (name: string): string[] =>
	[...MENU_ALIASES].filter(([, target]) => target === name).map(([alias]) => alias);

/** Where command `name` sorts in the menu: `SLASH_MENU_ORDER` first, others after them, skills last. */
export function menuRank(name: string, skill: boolean): number {
	if (skill) return SLASH_MENU_ORDER.length + 1;
	const at = SLASH_MENU_ORDER.indexOf(name);
	return at >= 0 ? at : SLASH_MENU_ORDER.length;
}

/** `command` carrying the other names that run it: they match in the menu and its row says "also /name". */
function withAliases(command: SlashCommand): SlashCommand {
	const aliases = menuAliasesOf(command.name);
	if (aliases.length === 0) return command;
	const also = `also ${aliases.map((alias) => `/${alias}`).join(" ")}`;
	return { ...command, aliases, description: command.description ? `${command.description} · ${also}` : also };
}

/** `commands` as the menu lists them: aliases are no rows but match their target, in `SLASH_MENU_ORDER`, others after them, skills last. */
export function menuCommands(commands: readonly SlashCommand[]): SlashCommand[] {
	const rank = (command: SlashCommand): number => menuRank(command.name, Boolean(command.skill));
	// Array.prototype.sort is stable, so equal ranks keep registration order.
	return commands
		.filter((command) => command.skill || !MENU_ALIASES.has(command.name))
		.map((command) => (command.skill ? command : withAliases(command)))
		.sort((a, b) => rank(a) - rank(b));
}

/** The command `query` names exactly (with or without its slash), if any. */
export function findCommand(commands: readonly SlashCommand[], query: string): SlashCommand | undefined {
	const name = query.trim().replace(/^\//, "");
	return name ? commands.find((command) => command.name === name) : undefined;
}
