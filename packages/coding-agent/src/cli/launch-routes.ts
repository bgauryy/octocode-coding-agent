import { FLAG_SPECS } from "./args/flags.ts";

/**
 * Which starts the terminal UI cannot own: the native launcher (`crates/octocode-tui/src/launcher`) sends them to Node
 * unchanged. A start with none of these, on a terminal, is a session: the launcher draws first and starts Node as its
 * host. Rust mirrors this through `crates/octocode-tui/fixtures/launch-routes.json`, which `test/launch-routes.test.ts`
 * keeps equal to what this module computes.
 */

/** Options after which a start is not an interactive session (print, RPC and ACP, help, version, listings, export, no input). */
const NON_INTERACTIVE_FLAGS = [
	"--print",
	"--mode",
	"--export",
	"--help",
	"--version",
	"--list-models",
	"--model-size",
	"--check-model-access",
	"--no-input",
] as const;

/** Top-level words handled before a session starts and not listed as commands (`src/cli.ts`). */
const INTERNAL_COMMANDS = ["__codemode-executor", "__web-daemon"] as const;

export interface LaunchRoutes {
	subcommands: string[];
	flags: string[];
	/** Options that consume the next separate argument as their value (when not written as `--flag=value`). */
	valueFlags: string[];
}

/** The routes for the commands `commandNames` (`CLI_COMMAND_NAMES`). */
export function launchRoutes(commandNames: readonly string[]): LaunchRoutes {
	const flags = NON_INTERACTIVE_FLAGS.flatMap((name) => {
		const spec = FLAG_SPECS.find((candidate) => candidate.name === name);
		if (!spec) throw new Error(`launch-routes: no flag ${name}`);
		return [name, ...(spec.short ? [spec.short] : [])];
	});
	const valueFlags = FLAG_SPECS.flatMap((spec) =>
		spec.kind === "value" || spec.kind === "list" || spec.kind === "csv"
			? [spec.name, ...(spec.short ? [spec.short] : [])]
			: [],
	);
	return { subcommands: [...commandNames, ...INTERNAL_COMMANDS], flags, valueFlags };
}
