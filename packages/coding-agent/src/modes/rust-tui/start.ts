/**
 * The Rust client is the default terminal UI (`OCTOCODE_TUI=node` opts out). The Node UI starts instead, with
 * one warning, when the binary is missing, the platform is Windows, the spawn or the handshake
 * fails, or the client crashes.
 */

import { resolve } from "node:path";
import type { AgentSessionRuntime } from "../../core/agent-session-runtime.ts";
import { namedRustTuiBinary, rustTuiUnavailable } from "./binary.ts";
import type { RustTuiOptions, StartupInputs } from "./index.ts";

export type { StartupInputs } from "./index.ts";

const warn = (message: string) => process.stderr.write(`Warning: ${message}\n`);

/**
 * The Node UI's inputs with the reason it starts instead as one startup warning: the Node UI repaints the screen and
 * its scrollback as it starts, so a line written before it would be gone; its startup summary and `/warnings` keep it.
 */
const withFallbackWarning = (inputs: StartupInputs, reason: string): StartupInputs => ({
	...inputs,
	startupDiagnostics: [
		...(inputs.startupDiagnostics ?? []),
		{ type: "warning", message: `${reason} Started the Node terminal UI instead.` },
	],
});

/**
 * Runs the client for this session, and exits the process when the client exits on its own. Otherwise resolves with
 * the startup inputs the Node UI should still send: only those the client never got to.
 */
export async function runChosenRustTui(
	runtime: AgentSessionRuntime,
	binary: string | undefined,
	inputs: StartupInputs,
	options: Pick<RustTuiOptions, "createFolderTrustAsker" | "verbose"> & { tuiMode?: "fullscreen" | "regular" } = {},
): Promise<StartupInputs> {
	if (process.env.OCTOCODE_TUI_INLINE)
		warn("OCTOCODE_TUI_INLINE is ignored: the Rust terminal UI always uses the full screen.");
	const unavailable = rustTuiUnavailable({
		platform: process.platform,
		binary,
		named: namedRustTuiBinary(),
		tuiMode: options.tuiMode ?? runtime.session.settingsManager.getTuiMode(),
	});
	if (unavailable !== undefined || binary === undefined)
		return withFallbackWarning(inputs, unavailable ?? "The Rust terminal UI is not built.");
	const { runRustTuiMode } = await import("./index.ts");
	// The path of the client's drop log, when the user asked for one; the client reads no settings or environment.
	const debugLog = process.env.OCTOCODE_TUI_DEBUG_LOG?.trim();
	const outcome = await runRustTuiMode(runtime, {
		binary,
		...(debugLog ? { debugLog: resolve(debugLog) } : {}),
		...inputs,
		createFolderTrustAsker: options.createFolderTrustAsker,
		verbose: options.verbose,
	});
	if (outcome.kind === "exited") process.exit(outcome.code);
	return withFallbackWarning(outcome.inputs, outcome.reason);
}
