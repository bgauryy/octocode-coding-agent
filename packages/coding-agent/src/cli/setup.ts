import { applyNoColor } from "./no-color.ts";
import { applyNoInput } from "./no-input.ts";
import { configureHttpDispatcher } from "../core/http-dispatcher.ts";
import { initialTitle, setProcessTitle, subagentIdentity } from "../octocode/shared/process-title.ts";
import { dropForeignChildEnv } from "../octocode/subagents/process/child-env.ts";
import { claimHostChannel } from "../modes/rust-tui/host-channel.ts";

export function setupCli(argv: readonly string[] = []): void {
	// An Octocode a subagent's command started is a top-level session, not that subagent.
	dropForeignChildEnv();
	claimHostChannel();
	// `octocode-agent-<role>-<id>`: subagents already know their final title, while on macOS a main/RPC host skips
	// the temporary `octocode-agent-main` LaunchServices check-in (~10 ms) because `session_start` sets its id moments later.
	if (process.platform !== "darwin" || subagentIdentity(process.env)) {
		setProcessTitle(initialTitle(process.env, "main"));
	}
	process.env.OCTOCODE_CODING_AGENT = "true";
	process.env.AI_AGENT = "octocode";
	process.emitWarning = () => {};
	applyNoColor(argv);
	applyNoInput(argv);

	// Configure undici before provider SDKs issue requests. Settings are applied
	// once SettingsManager has loaded global/project configuration.
	configureHttpDispatcher();
}
