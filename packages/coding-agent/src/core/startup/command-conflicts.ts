import type { FeatureHost } from "../features/index.ts";
import type { ResourceDiagnostic } from "../resource-loader.ts";
import { BUILTIN_SLASH_COMMANDS } from "../slash-commands.ts";

/** One warning per feature command that shares a name with a built-in command. */
export function getBuiltInCommandConflictDiagnostics(featureHost: FeatureHost): ResourceDiagnostic[] {
	const builtinNames = new Set(BUILTIN_SLASH_COMMANDS.map((command) => command.name));
	return (featureHost.getRegisteredCommands?.() ?? [])
		.filter((command) => builtinNames.has(command.name) && command.sourceInfo.owner !== "native")
		.map((command) => ({
			type: "warning" as const,
			message:
				command.invocationName === command.name
					? `Feature command '/${command.name}' conflicts with built-in interactive command. Skipping in autocomplete.`
					: `Feature command '/${command.name}' conflicts with built-in interactive command. Available as '/${command.invocationName}'.`,
			path: command.sourceInfo.path,
		}));
}
