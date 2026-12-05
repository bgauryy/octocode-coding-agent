import { shellParse } from "./native.ts";

/**
 * `command` without the here-document bodies, which the shell reads as data and expands no glob in: a quoted delimiter's
 * body (`<<'EOF'`) goes whole, an unquoted one keeps only what it runs (`$(…)` and backticks). The command as given when
 * it does not parse.
 */
export const withoutHeredocBodies = (command: string): string =>
	shellParse<string>("withoutHeredocBodies", { command });
