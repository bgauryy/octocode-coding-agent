/**
 * Legacy Node JS-TUI bug-report screen adapter (kept out of bug-report.ts so the Rust TUI bundle drops JS-TUI dialogs).
 */

import type { Container, TUI } from "@octocodeai/octocode-tui";
import type { AgentSession } from "../../../core/agent-session.ts";
import type { KeybindingsManager } from "../../../core/keybindings.ts";
import { theme } from "../../../theme/theme.ts";
import type { BugReportScreen } from "./bug-report.ts";
import { BorderedLoader } from "./components/bordered-loader.ts";
import { DialogEditorComponent } from "./components/dialog-editor.ts";
import { DialogSelectorComponent } from "./components/dialog-selector.ts";
import type { EditorSlot, SlotLease } from "./dialog-slot.ts";

type Overlay = Container & { dispose?: () => void };

/** A screen of dialogs in the editor slot. */
export function nodeBugReportScreen(
	ui: TUI,
	editorSlot: Pick<EditorSlot, "acquire">,
	keybindings: KeybindingsManager,
	session: AgentSession,
): BugReportScreen {
	return {
		input: (title, description, initialValue) =>
			new Promise((resolve) => {
				const finish = (value: string | null) => {
					lease.release();
					resolve(value);
				};
				const component = new DialogEditorComponent(
					ui,
					keybindings,
					title,
					initialValue,
					(value) => finish(value),
					() => finish(null),
					{ description },
					session.settingsManager.getExternalEditorCommand(),
				);
				const lease = showOverlay(editorSlot, component, () => finish(null));
			}),
		choose: (title, options, description) =>
			new Promise((resolve) => {
				const finish = (value?: string) => {
					lease.release();
					resolve(value);
				};
				const component = new DialogSelectorComponent(title, options, finish, () => finish(), {
					tui: ui,
					description,
				});
				const lease = showOverlay(editorSlot, component, () => finish());
			}),
		loader: (message) => {
			const loader = new BorderedLoader(ui, theme, message);
			const displaced = new AbortController();
			const lease = showOverlay(editorSlot, loader, () => displaced.abort());
			return { signal: AbortSignal.any([loader.signal, displaced.signal]), release: () => lease.release() };
		},
		stalls: () => ui.terminal.getOutputTelemetry?.().stalls,
	};
}

/** Mounts `component` in the editor slot; a dialog that opens meanwhile displaces it through `cancel`. */
function showOverlay(slot: Pick<EditorSlot, "acquire">, component: Overlay, cancel: () => void): SlotLease {
	const lease = slot.acquire({ cancel });
	lease.mount(component, component, () => component.dispose?.());
	return lease;
}
