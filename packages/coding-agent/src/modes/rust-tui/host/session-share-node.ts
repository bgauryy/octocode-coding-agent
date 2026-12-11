/**
 * Legacy Node JS-TUI share progress loader (kept out of session-share.ts so the Rust TUI bundle drops BorderedLoader).
 */

import type { TUI } from "@octocodeai/octocode-tui";
import { theme } from "../../../theme/theme.ts";
import { BorderedLoader } from "./components/bordered-loader.ts";
import type { EditorSlot } from "./dialog-slot.ts";
import type { SessionShareContext } from "./session-share.ts";
import type { StatusText } from "./types.ts";

/** The progress row: a loader in the editor slot; Escape cancels and says so. */
export function nodeShareProgress(
	ui: TUI,
	editorSlot: Pick<EditorSlot, "acquire">,
	showStatus: (message: StatusText) => void,
): SessionShareContext["beginProgress"] {
	return (message, stop) => {
		const loader = new BorderedLoader(ui, theme, message);
		let displaced = false;
		// A dialog that opens while the upload runs takes the slot; the upload is abandoned, not the dialog.
		const lease = editorSlot.acquire({
			cancel: () => {
				displaced = true;
				stop();
			},
		});
		lease.mount(loader, loader, () => loader.dispose());
		loader.onAbort = () => {
			stop();
			lease.release();
			showStatus("Share cancelled");
		};
		return { cancelled: () => loader.signal.aborted || displaced, release: () => lease.release() };
	};
}
