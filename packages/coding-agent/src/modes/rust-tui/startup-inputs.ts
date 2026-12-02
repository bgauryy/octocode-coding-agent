/**
 * The startup inputs: the notices the host shows as it starts and the prompts given on the command line (the initial
 * message, each `-m` message). The client gets them once, after its first snapshot, as the Node UI sends them; what it
 * never got to goes to the Node UI when that starts instead.
 */

import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { withInputOrigin } from "../../core/input-origin.ts";
import type { InteractiveModeOptions } from "../interactive/interactive-mode/types.ts";
import type { Bridge } from "./bridge.ts";
import { startupNotices } from "./surfaces.ts";

type PromptImages = InteractiveModeOptions["initialImages"];

/** What the Node UI is started with: the startup inputs the client did not get to. */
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

/** The startup inputs not yet shown or started, for the Node UI. */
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
	// A client that left before its snapshot saw nothing: the Node UI shows and sends it all.
	if (bridge.closed) return;
	startupNotices(bridge);
	for (const diagnostic of options.startupDiagnostics ?? [])
		bridge.notice(diagnostic.message, diagnostic.type === "error" ? "error" : "warning");
	if (options.modelFallbackMessage && bridge.session.model) bridge.notice(options.modelFallbackMessage, "warning");
	progress.notices = true;
	for (const prompt of startupPrompts(options)) {
		// Each prompt waits for its run; a client gone meanwhile leaves the rest to the Node UI.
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
