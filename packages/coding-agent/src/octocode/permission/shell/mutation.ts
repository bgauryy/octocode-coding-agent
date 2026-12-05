import { initializeBashSyntax } from "../bash-syntax.ts";
import type { ShellMutation } from "./mutation-types.ts";
import { hostEnvironment, shellParse } from "./native.ts";

export type { ShellMutation } from "./mutation-types.ts";
export { parsedShell } from "./commands.ts";

/**
 * What a bash command line changes, as the Rust parse reads it (`shellMutation`): files it writes, folders it creates or
 * removes, areas it may change, and why a part could not be read, read against `env`, the line's environment. A guard
 * against mistakes, not a boundary.
 */
export const shellMutation = (command: string, env: NodeJS.ProcessEnv = process.env): ShellMutation =>
	shellParse<ShellMutation>("mutation", { command, env: hostEnvironment(env) });

/**
 * The paths a bash command may change, for the reservation check: the writes the parse found, and when it could not
 * read the line (and it is no plain reader), every word that could be a path, so a peer's reserved file still blocks it.
 */
export const reservationTargets = (command: string): string[] =>
	shellParse<string[]>("reservationTargets", { command });

/** Loads the parser; resolves also when the addon is missing, so the first parse reports that. */
export const shellParserReady = (): Promise<void> => initializeBashSyntax().catch(() => undefined);
