import type { ParsedCommand, ParsedShell } from "../../shared/shell-commands.ts";
import { initializeBashSyntax } from "../bash-syntax.ts";
import { hostEnvironment, shellParse } from "./native.ts";

type Wire = {
	commands: Array<Omit<ParsedCommand, "literals"> & { literals: Array<string | null> }>;
	functions: string[];
};

/**
 * Every simple command of a bash command line as the Rust parse finds it, with the code each passes on (`bash -c`,
 * `eval`, `trap`, `find -exec`) read too; code it cannot read comes back `opaque`. Undefined when the parse failed
 * (errors, size, time). The contract is `shared/shell-commands.ts`.
 */
export async function parsedShell(
	command: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<ParsedShell | undefined> {
	await initializeBashSyntax().catch(() => undefined);
	const found = shellParse<Wire | null>("commands", { command, env: hostEnvironment(env) });
	if (!found) return undefined;
	return {
		commands: found.commands.map((each) => ({
			...each,
			literals: each.literals.map((literal) => literal ?? undefined),
		})),
		functions: found.functions,
	};
}
