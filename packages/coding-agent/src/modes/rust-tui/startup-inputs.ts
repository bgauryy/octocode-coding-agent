/**
 * The startup inputs: the notices the host shows as it starts and the prompts given on the command line (the initial
 * message, each `-m` message). The client gets them once, after its first snapshot; what it
 * never got to goes to the caller when the client could not take it.
 */

import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { getWarningRegistry } from "../../core/application/warnings.ts";
import { withInputOrigin } from "../../core/input-origin.ts";
import type { InteractiveModeOptions } from "./host/types.ts";
import type { Bridge } from "./bridge.ts";
import { reportSessionStartupWarnings, reportTmuxWarning } from "../../core/startup/session-warnings.ts";
import { reportStartupDiagnostics, reportStartupWarning } from "../../core/startup/warning-reports.ts";
import { startupNotices } from "./surfaces.ts";

type PromptImages = InteractiveModeOptions["initialImages"];

/** What the caller still sends: the startup inputs the client did not get to. */
export type StartupInputs = Pick<
	InteractiveModeOptions,
	"initialMessage" | "initialImages" | "initialMessages" | "startupDiagnostics" | "modelFallbackMessage"
>;

/** How far the startup inputs got: notices shown, prompts started. */
export interface StartupProgress {
	notices: boolean;
	prompts: number;
}

const startupPrompts = (options: StartupInputs): Array<{ text: string; images?: PromptImages }> => [
	...(options.initialMessage
		? [{ text: options.initialMessage, ...(options.initialImages ? { images: options.initialImages } : {}) }]
		: []),
	...(options.initialMessages ?? []).map((text) => ({ text })),
];

/** The startup inputs not yet shown or started. */
export function unsentInputs(options: StartupInputs, progress: StartupProgress): StartupInputs {
	const initial = options.initialMessage ? 1 : 0;
	const messages = (options.initialMessages ?? []).slice(Math.max(0, progress.prompts - initial));
	return {
		...(!progress.notices && options.startupDiagnostics ? { startupDiagnostics: options.startupDiagnostics } : {}),
		...(!progress.notices && options.modelFallbackMessage
			? { modelFallbackMessage: options.modelFallbackMessage }
			: {}),
		...(options.initialMessage && progress.prompts === 0
			? {
					initialMessage: options.initialMessage,
					...(options.initialImages ? { initialImages: options.initialImages } : {}),
				}
			: {}),
		...(messages.length > 0 ? { initialMessages: messages } : {}),
	};
}

/**
 * The startup inputs, once, after the snapshot: the host's own startup notices (the resumed session, keybinding and
 * theme problems), the startup diagnostics, then the initial message and each `-m` message.
 */
export async function sendStartupInputs(
	bridge: Bridge,
	options: StartupInputs,
	progress: StartupProgress,
): Promise<void> {
	// A client that left before its snapshot saw nothing: the caller shows and sends it all.
	if (bridge.closed) return;
	startupNotices(bridge);
	// Startup problems are registry entries: the client's summary names them and `/warnings` lists them.
	getWarningRegistry().batch(() => {
		reportStartupDiagnostics(options.startupDiagnostics ?? [], (message) => bridge.notice(message, "info"));
		if (options.modelFallbackMessage && bridge.session.model)
			reportStartupWarning("routing:saved-default", "routing", options.modelFallbackMessage, "/providers");
		// What the startup listing files besides: context and skill problems, feature problems, the last crash, then tmux.
		reportSessionStartupWarnings(bridge.session);
	});
	bridge.run(() => reportTmuxWarning());
	progress.notices = true;
	for (const prompt of startupPrompts(options)) {
		// Each prompt waits for its run; a client gone meanwhile leaves the rest to the caller.
		if (bridge.closed) return;
		progress.prompts++;
		try {
			await withInputOrigin("terminal", () =>
				bridge.port.invoke("prompt", prompt.text, prompt.images ? { images: prompt.images } : {}),
			);
		} catch (error) {
			bridge.notice(errorMessage(error), "error");
		}
	}
}
