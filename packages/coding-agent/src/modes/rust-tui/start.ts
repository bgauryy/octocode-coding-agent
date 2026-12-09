/**
 * The Rust client is the only terminal UI. When it cannot run (Windows, missing binary, failed spawn or handshake,
 * a crash) the process says why and exits 1: print mode (`-p`) and RPC mode need no terminal client.
 */

import { resolve } from "node:path";
import type { AgentSessionRuntime } from "../../core/agent-session-runtime.ts";
import { namedRustTuiBinary, rustTuiUnavailable } from "./binary.ts";
import type { RustTuiOptions, StartupInputs } from "./index.ts";

export type { StartupInputs } from "./index.ts";

const warn = (message: string) => process.stderr.write(`Warning: ${message}\n`);

/** Ends the process with `reason` and the two ways forward: build the client, or run without a terminal UI. */
function failUnavailable(reason: string): never {
	process.stderr.write(
		`Error: ${reason}\nBuild the terminal client with \`yarn build:rust\`, or run print mode (\`-p\`) without a terminal UI.\n`,
	);
	process.exit(1);
}

/** Runs the client for this session and exits the process with the client's exit code; exits 1 when it cannot run. */
export async function runRustTui(
	runtime: AgentSessionRuntime,
	binary: string | undefined,
	inputs: StartupInputs,
	options: Pick<RustTuiOptions, "createFolderTrustAsker" | "verbose"> & { tuiMode?: "fullscreen" | "regular" } = {},
): Promise<never> {
	if (process.env.OCTOCODE_TUI_INLINE)
		warn("OCTOCODE_TUI_INLINE is ignored: use --tui-mode regular or the tuiMode setting.");
	const unavailable = rustTuiUnavailable({ platform: process.platform, binary, named: namedRustTuiBinary() });
	if (unavailable !== undefined || binary === undefined)
		return failUnavailable(unavailable ?? "The Rust terminal UI is not built.");
	const { runRustTuiMode } = await import("./index.ts");
	// The path of the client's drop log, when the user asked for one; the client reads no settings or environment.
	const debugLog = process.env.OCTOCODE_TUI_DEBUG_LOG?.trim();
	const outcome = await runRustTuiMode(runtime, {
		binary,
		...(debugLog ? { debugLog: resolve(debugLog) } : {}),
		...inputs,
		createFolderTrustAsker: options.createFolderTrustAsker,
		verbose: options.verbose,
		tuiMode: options.tuiMode ?? runtime.session.settingsManager.getTuiMode(),
	});
	if (outcome.kind === "exited") process.exit(outcome.code);
	return failUnavailable(outcome.reason);
}
