/**
 * The Rust client is the only terminal UI, and it starts this process: `octocode-tui` runs Node as its host
 * (`crates/octocode-tui/src/launcher.rs`). A process that was not started that way cannot draw a terminal UI: it says
 * so and exits 1. Print mode (`-p`) and RPC mode need no terminal client.
 */

import type { AgentSessionRuntime } from "../../core/agent-session-runtime.ts";
import { drainStdio } from "../../main/drain-stdio.ts";
import type { RustTuiOptions, StartupInputs } from "./index.ts";
import { hostChannelFd } from "./host-channel.ts";

export type { StartupInputs } from "./index.ts";

/** Ends the process with `reason` and the two ways forward: start through the terminal client, or print mode. */
async function failUnavailable(reason: string): Promise<never> {
	process.stderr.write(
		`Error: ${reason}\nBuild the terminal client with \`yarn build:rust\` and start \`octocode\`, or run print mode (\`-p\`) without a terminal UI.\n`,
	);
	await drainStdio();
	process.exit(1);
}

/** Serves the client that started this process and exits with the outcome; exits 1 when there is none. */
export async function runRustTui(
	runtime: AgentSessionRuntime,
	inputs: StartupInputs,
	options: Pick<RustTuiOptions, "createFolderTrustAsker" | "verbose"> = {},
): Promise<never> {
	if (hostChannelFd() === undefined)
		return failUnavailable(
			"The terminal UI is started by the octocode-tui program, which is not running this process.",
		);
	const { runRustTuiMode } = await import("./index.ts");
	const outcome = await runRustTuiMode(runtime, {
		...inputs,
		createFolderTrustAsker: options.createFolderTrustAsker,
		verbose: options.verbose,
	});
	await drainStdio();
	if (outcome.kind === "exited") process.exit(outcome.code);
	return failUnavailable(outcome.reason);
}
