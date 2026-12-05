import {
	type RpcPanelClientFrame,
	type RpcPanelHostFrame,
	parseRpcPanelHostFrame,
} from "@octocodeai/octocode-contracts";
import { KeybindingsManager } from "../../../core/keybindings.ts";
import { createExtensionUi, type ExtensionMembers } from "../../rust-tui/extension-ui.ts";

/** Where panel frames go; the host's `RpcOutput` satisfies it. */
type PanelOutput = (frame: object) => void;

/** `ui.custom` and `onTerminalInput` for an RPC client: the host renders, the client draws lines and sends keys. */
export interface RpcPanels {
	members: Pick<ExtensionMembers, "custom" | "onTerminalInput">;
	/** Applies a client frame; a handler that throws throws here. */
	handle(frame: RpcPanelClientFrame): Promise<void>;
	/** Closes every open panel (the client went away). */
	reset(): void;
}

export function createRpcPanels(output: PanelOutput): RpcPanels {
	const keybindings = KeybindingsManager.create();
	const ui = createExtensionUi({
		keybindings: () => keybindings,
		send(frame) {
			// Editor frames have no RPC meaning: the client owns its editor.
			const panel: RpcPanelHostFrame | undefined = parseRpcPanelHostFrame(frame);
			if (panel) output({ type: "extension_ui_request", id: crypto.randomUUID(), method: "panel", frame: panel });
		},
	});
	return {
		members: { custom: ui.members.custom, onTerminalInput: ui.members.onTerminalInput },
		handle: (frame) => ui.handle(frame),
		reset: () => ui.reset(),
	};
}
