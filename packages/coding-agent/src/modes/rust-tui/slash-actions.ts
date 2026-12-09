/**
 * The slash forms the client has no view for, served by the host with the client's dialogs: `/fork pane|window`,
 * `/links <scope>`, `/copy <kind>` and `/diff --editor`. Each reuses the host-neutral handler, and
 * answers `ran` at once; what the handler reports arrives as the client's notices.
 */

import type { TerminalSubmitOutcome } from "@octocodeai/octocode-contracts";
import { openEditorDiff } from "../editor-diff.ts";
import { handleLinksCommand, handleSemanticCopy, type ActionHost } from "../reference-actions.ts";
import { openReferenceWith, type ReferenceNotices } from "../reference-opener.ts";
import { handleForkLaunchCommand } from "../../octocode/terminal-launch/fork-launch.ts";
import type { Bridge } from "./bridge.ts";
import { uiRequest } from "./session-ui.ts";

type Outcome = TerminalSubmitOutcome;

/** Where a handler's statuses, warnings and errors go: the client's notices, and the session's opener settings. */
function notices(bridge: Bridge): ReferenceNotices & ForkNotices {
	return {
		settingsManager: bridge.session.settingsManager,
		showStatus: (message) => bridge.status(message),
		showWarning: (message) => bridge.notice(message, "warning"),
		showError: (message) => bridge.notice(message, "error"),
	};
}
type ForkNotices = Pick<ActionHost, "showStatus" | "showWarning" | "showError">;

/** A terminal editor runs on the client, which owns the terminal: it suspends, runs the program and restores. */
export const foregroundOnClient =
	(bridge: Pick<Bridge, "send">) =>
	async (invocation: { command: string; args: readonly string[] }): Promise<void> => {
		bridge.send(uiRequest({ method: "run_foreground", command: invocation.command, args: [...invocation.args] }));
	};

function actionHost(bridge: Bridge): ActionHost {
	const shown = notices(bridge);
	return {
		session: bridge.session,
		sessionManager: bridge.session.sessionManager,
		...shown,
		choose: (title, labels) => bridge.ui.ui.select(title, labels),
		open: (target) => openReferenceWith(shown, target, foregroundOnClient(bridge)),
	};
}

const ran = (command: string): Outcome => ({ kind: "ran", command });

/** `/fork pane [right|down]` and `/fork window`: a fork of this session in a new tmux pane or window. */
export function forkLaunch(bridge: Bridge, args: string): Outcome {
	const host = { ...notices(bridge), sessionManager: bridge.session.sessionManager };
	bridge.run(() => handleForkLaunchCommand(host, args));
	return ran("fork");
}

/** `/links <scope>`: the references of this session (`all`, `message`) or a filter, chosen with the client's selects. */
export function links(bridge: Bridge, args: string): Outcome {
	bridge.run(() => handleLinksCommand(actionHost(bridge), args.trim()));
	return ran("links");
}

/** `/copy <kind>` other than the message the client copies: markdown, references, code and location. */
export function copyKind(bridge: Bridge, args: string): Outcome {
	bridge.run(() => handleSemanticCopy(actionHost(bridge), args.trim()));
	return ran("copy");
}

/** `/diff --editor <before> <after>`: the configured editor's diff view, started by the host. */
export function diffEditor(bridge: Bridge, args: string): Outcome {
	const rest = args.replace(/^--editor\s*/, "");
	bridge.run(() =>
		openEditorDiff(
			{ ...notices(bridge), sessionManager: bridge.session.sessionManager },
			rest,
			foregroundOnClient(bridge),
		),
	);
	return ran("diff");
}
