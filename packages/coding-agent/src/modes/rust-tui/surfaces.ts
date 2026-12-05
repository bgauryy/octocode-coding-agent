/**
 * The Node UI's steps the bridge runs with the client's dialogs and notices instead of Node screens: resuming a session
 * and importing one, the notices the Node UI shows as it starts, `/changelog` as a report, and what to use instead for
 * a form the client does not offer.
 */

import { homeTilde } from "@octocodeai/octocode-common/home-tilde";
import type { TerminalSubmitOutcome } from "@octocodeai/octocode-contracts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import type { CommandActions } from "../../core/features/index.ts";
import { keybindingProblems } from "../../core/keybindings.ts";
import { formatMissingSessionCwdPrompt, type MissingSessionCwdError } from "../../core/session-cwd.ts";
import { changelogMarkdown } from "../../utils/changelog.ts";
import { headlessCommandActions } from "../headless-actions.ts";
import { formatResumeNotice } from "../interactive/interactive-mode/resume-notice.ts";
import { handleImportCommand, type ImportCommandPort } from "../interactive/interactive-mode/session-file-commands.ts";
import {
	handleResumeSession,
	offerForkOfTornSession,
	type ResumeSessionPort,
} from "../interactive/interactive-mode/session-navigation.ts";
import { createSessionControls } from "../rpc/rpc-mode/session-controls.ts";
import type { AgentSession } from "../../core/agent-session.ts";
import type { AgentSessionRuntime } from "../../core/agent-session-runtime.ts";
import type { StartupReason } from "./meta.ts";
import type { ClientUi } from "./session-ui.ts";

/**
 * What these steps use of the bridge, which calls them (`bridge.ts` imports this module, so it is named here rather
 * than imported from there).
 */
export interface BridgeSurface {
	readonly runtime: AgentSessionRuntime;
	readonly session: AgentSession;
	readonly ui: ClientUi;
	status(message: string): void;
	notice(message: string, level: "info" | "warning" | "error"): void;
	expect<T>(reason: StartupReason, run: () => Promise<T>): Promise<T>;
	resetFeatureUi(): void;
	afterReload(): void;
	beginNotices(): void;
}

type Outcome = TerminalSubmitOutcome;

/** The session's answer to "Session cwd not found": the folder the client confirms, or none. */
/** A fatal runtime error in a command the Rust UI serves is the command's refusal: the client shows it. */
const rethrowFatal = async (prefix: string, error: unknown): Promise<never> => {
	throw new Error(`${prefix}: ${errorMessage(error)}`);
};

const missingCwd = (bridge: BridgeSurface) => async (error: MissingSessionCwdError) =>
	(await bridge.ui.ui.confirm("Session cwd not found", formatMissingSessionCwdPrompt(error.issue)))
		? error.issue.fallbackCwd
		: undefined;

/**
 * A command or form the client does not offer: a warning says why and where to go, and the line is done (`ran`), so
 * the editor clears and Enter does not repeat the notice.
 */
export function excluded(bridge: Pick<BridgeSurface, "notice">, name: string): Outcome {
	bridge.notice(
		`/${name} is not available in the Rust terminal UI. Start Octocode with OCTOCODE_TUI=node to use it.`,
		"warning",
	);
	return { kind: "ran", command: name };
}

/** `/changelog`: every entry, newest first, as a report cell. */
export function changelog(): Outcome {
	return { kind: "report", title: "What's New", markdown: changelogMarkdown() };
}

/**
 * `/import <path.jsonl>`: the Node command's checks, confirmation, folder question and switch, with the client's
 * dialogs. A warning or error it reports refuses the line; otherwise what it said is the outcome's message.
 */
export async function importSession(bridge: BridgeSurface, text: string): Promise<Outcome> {
	const said: Array<{ level: "info" | "warning" | "error"; text: string }> = [];
	const confirm = (title: string, message: string) => bridge.ui.ui.confirm(title, message);
	// The Node command reaches its host through these members only; the client asks and shows them instead.
	const host: ImportCommandPort = {
		runtimeHost: bridge.runtime,
		showConfirmDialog: confirm,
		showStatus: (message: string) => said.push({ level: "info", text: message }),
		showWarning: (message: string) => said.push({ level: "warning", text: message }),
		showError: (message: string) => said.push({ level: "error", text: message }),
		clearStatusIndicator: () => {},
		promptForMissingSessionCwd: missingCwd(bridge),
		handleFatalRuntimeError: rethrowFatal,
	};
	try {
		await bridge.expect("resume", () => handleImportCommand(host, text));
	} catch (error) {
		return { kind: "refused", message: errorMessage(error) };
	}
	const problem = said.find((entry) => entry.level !== "info");
	if (problem) return { kind: "refused", message: problem.text };
	const message = said.map((entry) => entry.text).join("\n");
	return { kind: "ran", command: "import", ...(message ? { message } : {}) };
}

/**
 * The session controls a command's context gets in the bridge: a reload resends every host frame, a session switch
 * rebinds for its reason, and resuming runs the Node UI's resume (`handleResumeSession`): its checks (the open session,
 * a session another process has open, a folder that is gone), the switch and its `Resumed …` status.
 */
export function bridgeCommandActions(bridge: BridgeSurface): CommandActions {
	const controls = createSessionControls(bridge.runtime, false);
	const resumeHost: ResumeSessionPort = {
		get sessionManager() {
			return bridge.session.sessionManager;
		},
		runtimeHost: {
			switchSession: (path: string, options?: Parameters<CommandActions["switchSession"]>[1]) =>
				bridge.expect("resume", () => controls.switchSession(path, options)),
		},
		showConfirmDialog: (title: string, message: string) => bridge.ui.ui.confirm(title, message),
		showStatus: (message: string) => bridge.status(message),
		showWarning: (message: string) => bridge.notice(message, "warning"),
		clearStatusIndicator: () => {},
		promptForMissingSessionCwd: missingCwd(bridge),
		handleFatalRuntimeError: rethrowFatal,
	};
	return {
		...headlessCommandActions(() => bridge.session),
		reload: async () => {
			bridge.resetFeatureUi();
			await bridge.session.reload();
			bridge.afterReload();
		},
		newSession: (options) => bridge.expect("new", () => controls.newSession(options)),
		fork: (entryId, options) => bridge.expect("fork", () => controls.fork(entryId, options)),
		switchSession: (path, options) => handleResumeSession(resumeHost, path, options),
	};
}

/** One warning per keybindings file the loader skips in whole or in part, as the Node UI's startup warnings list them. */
export function keybindingNotices(bridge: BridgeSurface): void {
	for (const { path, problem } of keybindingProblems()) bridge.notice(`${homeTilde(path)}: ${problem}`, "warning");
}

/**
 * After the first snapshot, what the Node UI says as it starts: the session it resumed and a record of it cut off when
 * it was written, the keybinding entries the loader skipped, and (`beginNotices`) a theme that did not load.
 */
export function startupNotices(bridge: BridgeSurface): void {
	const manager = bridge.session.sessionManager;
	if (manager.getEntries().some((entry) => entry.type === "message"))
		bridge.status(formatResumeNotice({ sessionManager: manager }));
	void offerForkOfTornSession(
		{ showWarning: (message) => bridge.notice(message, "warning") },
		manager.getSessionFile(),
	);
	keybindingNotices(bridge);
	bridge.beginNotices();
}
