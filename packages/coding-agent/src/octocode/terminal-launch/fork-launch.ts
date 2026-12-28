/** `/fork pane [right|down]` and `/fork window`: open a fork of this session in a new tmux pane or window. */

import { existsSync } from "node:fs";
import { getCliInvocation } from "../../config.ts";
import { hasCmuxSession, hasTmuxSession } from "@octocodeai/octocode-common/multiplexer";
import { launchInCmux } from "./cmux.ts";
import { forwardedLaunchEnv, launchInTmux, type TmuxLaunchRequest } from "./tmux.ts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";

const FORK_LAUNCH_USAGE = "Usage: /fork [pane [right|down] | window]";

/** What the launch asks of its host: the session file's place, and where to say what happened. */
export interface ForkLaunchHost {
	sessionManager: { getSessionFile(): string | undefined; getSessionDir(): string; getCwd(): string };
	showError(message: string): void;
	showStatus(message: string): void;
	showWarning(message: string): void;
}

/** Where `/fork`'s arguments ask to open the fork, or undefined when they are not a launch request. */
export function parseForkLaunch(args: string): Pick<TmuxLaunchRequest, "placement" | "direction"> | undefined {
	const [place, direction, ...rest] = args.trim().toLowerCase().split(/\s+/u);
	if (rest.length > 0) return undefined;
	if (place === "window" && direction === undefined) return { placement: "window" };
	if (place !== "pane") return undefined;
	if (direction === undefined || direction === "right") return { placement: "pane", direction: "right" };
	if (direction === "down") return { placement: "pane", direction: "down" };
	return undefined;
}

/**
 * Handles `/fork`'s launch arguments; anything else shows the usage line. The tmux gate, the variables forwarded to the
 * new pane and the launch itself all read one `env`, so an injected environment drives all three.
 */
export async function handleForkLaunchCommand(
	host: ForkLaunchHost,
	args: string,
	env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
	const where = parseForkLaunch(args);
	if (!where) return host.showWarning(FORK_LAUNCH_USAGE);
	const inTmux = hasTmuxSession(env);
	const inCmux = !inTmux && hasCmuxSession(env);
	if (!inTmux && !inCmux) {
		return host.showError("/fork pane and /fork window need Octocode to run inside tmux or cmux.");
	}
	const sessionFile = host.sessionManager.getSessionFile();
	if (!sessionFile || !existsSync(sessionFile)) return host.showStatus("Nothing to fork yet");

	const { command, prefix } = getCliInvocation();
	const request: TmuxLaunchRequest = {
		...where,
		command: [command, ...prefix, "--fork", sessionFile, "--session-dir", host.sessionManager.getSessionDir()],
		cwd: host.sessionManager.getCwd(),
		env: forwardedLaunchEnv(env),
	};
	const muxName = inTmux ? "tmux" : "cmux";
	try {
		const result = inTmux ? await launchInTmux(request, { env }) : await launchInCmux(request, { env });
		const unit = inCmux ? (result.placement === "pane" ? "split" : "workspace") : result.placement;
		host.showStatus(`Opened fork in ${muxName} ${unit} ${result.id}`);
	} catch (error: unknown) {
		host.showError(`Could not open the fork in ${muxName}: ${errorMessage(error)}`);
	}
}
