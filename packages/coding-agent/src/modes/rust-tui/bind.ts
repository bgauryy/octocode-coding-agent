import "../../octocode/mcp-host/ui-install.ts";
import { animationClock } from "@octocodeai/octocode-tui";
import type { TerminalHostFrame } from "@octocodeai/octocode-contracts";
import type { BoundaryRecovery } from "../../core/boundary-recovery.ts";
import type { AgentSession } from "../../core/agent-session.ts";
import { getWarningRegistry } from "../../core/application/warnings.ts";
import type { CommandActions } from "../../core/features/index.ts";
import type { KeybindingsManager } from "../../core/keybindings.ts";
import type { PendingUiRequests } from "../rpc/rpc-mode/ui-context.ts";
import type { HostCommandsFeed } from "./commands.ts";
import type { DialogPorts, OpenDialogs } from "./dialog.ts";
import type { BridgeFooter } from "./footer.ts";
import type { SentText } from "./open.ts";
import { showPage } from "./page.ts";
import type { PendingDialogs } from "./pending-dialogs.ts";
import type { SessionPickers } from "./pick-session.ts";
import { type ClientUi, createClientUi, uiRequest } from "./session-ui.ts";
import { registerSessionThemes } from "./theme.ts";
import type { TerminalClient } from "./transport.ts";

/** What binding reads of the bridge. */
export interface BindHost {
	readonly session: AgentSession;
	readonly client: TerminalClient;
	readonly pending: PendingUiRequests;
	readonly uiAbort: AbortController;
	readonly sessionSignal: AbortSignal;
	readonly holds: Map<string, () => void>;
	readonly footer: BridgeFooter;
	readonly recovery: BoundaryRecovery;
	readonly pickers: SessionPickers;
	readonly dialogs: DialogPorts;
	readonly commands: HostCommandsFeed;
	readonly keybindings: KeybindingsManager;
	shutdownRequested: boolean;
	send(frame: TerminalHostFrame): void;
	run(work: () => Promise<void>): void;
	notice(message: string, level?: "info" | "warning" | "error"): void;
	setTheme(name: string, save: boolean): { success: boolean; error?: string };
}

/**
 * Binds the bridge's session features in `terminal-client` mode with the client-mode `SessionUI`. `adopt` receives the
 * UI before the features start, since they may reach it while they bind.
 */
export async function bindClientFeatures(
	bridge: BindHost,
	commandActions: CommandActions,
	adopt: (ui: ClientUi) => void,
): Promise<void> {
	const ui = createClientUi({
		send: (frame) => bridge.send(frame),
		pending: bridge.pending,
		signal: bridge.sessionSignal,
		holds: bridge.holds,
		recovery: bridge.recovery,
		setStatus: (key, text, tone) =>
			bridge.recovery.guard("footer status", () => bridge.footer.setStatus(key, text, tone)),
		setFooterState: (state) => bridge.recovery.guard("footer state", () => bridge.footer.setState(state)),
		pickSession: (options) => bridge.pickers.pick(options),
		page: (view, opts) => showPage(bridge.dialogs, view, opts),
		setTheme: (name) =>
			bridge.recovery.guard("theme", () => bridge.setTheme(name, false), {
				success: false,
				error: "Theme update failed",
			}) ?? { success: false, error: "Theme update failed" },
		keybindings: () => bridge.keybindings,
	});
	adopt(ui);
	await bridge.session.bindFeatures({
		mode: "terminal-client",
		uiContext: ui.ui,
		commandContextActions: commandActions,
		// The client ends on SIGTERM (it restores the terminal first); the run in progress finishes before.
		shutdownHandler: () => {
			if (bridge.shutdownRequested) return;
			bridge.shutdownRequested = true;
			bridge.run(async () => {
				await bridge.session.waitForIdle();
				bridge.client.kill("SIGTERM");
			});
		},
		onError: (error) => bridge.recovery.report(`feature (${error.source})`, new Error(error.error)),
	});
	// The features may have added themes as they started (the caller resends `host.meta` when that matters).
	registerSessionThemes(bridge.session);
	bridge.commands.follow(bridge.session);
	// With the features bound their errors are heard: a completer that failed for the menu is said now.
	bridge.commands.refresh(bridge.session);
}

/**
 * What the features drew goes with them, before a reload or a session switch
 * it: their footer statuses, their widgets and the working row's text and indicator. The next features draw their own.
 */
export function clearFeatureUi(host: Pick<BindHost, "footer" | "send">, ui: ClientUi | undefined): void {
	host.footer.data.clearFeatureStatuses();
	ui?.clearWidgets();
	host.send(uiRequest({ method: "setWorkingMessage" }));
	host.send(uiRequest({ method: "setWorkingIndicator" }));
}

export function syncMotionSettings(session: AgentSession): void {
	animationClock.setReducedMotion(session.settingsManager.isReduceMotionActive());
}

/** Process-level startup warnings that survive a session switch (`rebind`). */
const isProcessStartupWarning = (id: string): boolean =>
	id.startsWith("settings:startup:") || id === "terminal:tmux" || id === "routing:saved-default";

/** A session switch: the old session's dialogs, countdowns, shown links and session warnings go with it. */
export function resetSessionIsolation(
	host: {
		readonly pendingDialogs: PendingDialogs;
		readonly holds: Map<string, () => void>;
		readonly sent: SentText;
		send(frame: TerminalHostFrame): void;
	},
	asked: OpenDialogs,
): void {
	for (const request of asked.clear()) host.send({ type: "ui.dismiss", id: request.id });
	host.pendingDialogs.cancelAll();
	host.holds.clear();
	host.sent.clear();
	getWarningRegistry().clear((entry) => isProcessStartupWarning(entry.id));
}
