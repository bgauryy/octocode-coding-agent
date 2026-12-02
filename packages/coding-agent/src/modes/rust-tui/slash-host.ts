/**
 * The slash-table rows the host runs itself (`slash-table.ts`, disposition host): the model and thinking controls,
 * renaming, new sessions, clones, compaction, export, reload and quit, each through the same session operation and
 * with the same texts as the Node UI's handler. Each answers with the outcome the client performs; an answer the Node
 * UI shows as a status (`showStatus`) carries the status owner, so the next status replaces it.
 */

import type { TerminalSubmitOutcome } from "@octocodeai/octocode-contracts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { SessionNameError } from "../../core/agent-session-runtime.ts";
import { theme } from "../../theme/theme.ts";
import { findExactModelMatch, type handleModelCommand } from "../interactive/interactive-mode/model-controls.ts";
import { getPathCommandArgument, unsaved } from "../interactive/interactive-mode/session-file-commands.ts";
import type { Bridge } from "./bridge.ts";
import { STATUS_OWNER } from "./session-ui.ts";

type Outcome = TerminalSubmitOutcome;

const ran = (command: string, message?: string): Outcome => ({
	kind: "ran",
	command,
	...(message !== undefined ? { message } : {}),
});
/** A command's answer the Node UI shows as a status line. */
export const ranStatus = (command: string, message: string): Outcome => ({
	kind: "ran",
	command,
	message,
	owner: STATUS_OWNER,
});
const refused = (message: string): Outcome => ({ kind: "refused", message });

/** The picker the Node model controls asked for, with its search. */
export interface OpenedPicker {
	view?: "model" | "thinking";
	query?: string;
}

/**
 * What the Node UI's model and thinking controls (`model-controls.ts`) ask of their host, served by the client: their
 * statuses, warnings and confirmations go to the client, and a picker they open is recorded in `opened` for the
 * submit's `open` outcome.
 */
export function modelControls(bridge: Bridge, opened: OpenedPicker = {}): Parameters<typeof handleModelCommand>[0] {
	const host = {
		get session() {
			return bridge.session;
		},
		get settingsManager() {
			return bridge.session.settingsManager;
		},
		findExactModelMatch: (term: string) => findExactModelMatch(host, term),
		// The notice about an old Claude subscription token reads the Node UI's notice store; the client has none.
		maybeWarnAboutAnthropicSubscriptionAuth: async () => {},
		showConfirmDialog: (title: string, message: string) => bridge.ui.ui.confirm(title, message),
		showStatus: (message: string) => bridge.status(message),
		showWarning: (message: string) => bridge.notice(message, "warning"),
		showError: (message: string) => bridge.notice(message, "error"),
		showModelSelector: async (query?: string) => {
			opened.view = "model";
			if (query) opened.query = query;
		},
		showSelector: async () => {
			opened.view = "thinking";
		},
		updateAvailableProviderCount: () => bridge.footer.countProviders(bridge.session),
		updateEditorBorderColor: () => {},
		ui: { requestRender: () => {} },
	} as unknown as Parameters<typeof handleModelCommand>[0];
	return host;
}

export function rename(bridge: Bridge, args: string): Outcome {
	const name = args.trim();
	const manager = bridge.session.sessionManager;
	if (!name) {
		const current = manager.getSessionName();
		return current ? ran("rename", `Session name: ${current}`) : refused("Usage: /rename <name>");
	}
	bridge.port.invoke("setSessionName", name);
	const saved = manager.getSessionName();
	if (saved !== name)
		bridge.notice(`Session name was normalized from ${JSON.stringify(name)} to ${JSON.stringify(saved)}`, "warning");
	bridge.sendMeta();
	const kept = unsaved(manager) ? " · kept once the session has a message" : "";
	return ran("rename", `Session name set: ${saved ?? name}${kept}`);
}

/**
 * `/new`, `/clear`, `/reset` `[name for the current session]`: a fresh session; the rebind sends its frames. A session
 * with no message is never written, so the name it had, or the one typed for it, goes with it, and the answer says so.
 */
export async function newSession(bridge: Bridge, args: string): Promise<Outcome> {
	const previousName = args.trim() || undefined;
	const manager = bridge.session.sessionManager;
	const dropped = unsaved(manager) ? previousName || manager.getSessionName() : undefined;
	try {
		const result = await bridge.expect("new", () =>
			bridge.runtime.newSession(previousName ? { previousName } : undefined),
		);
		if (result.cancelled) return ranStatus("new", "New session cancelled.");
		return ran(
			"new",
			dropped
				? `New session started · the previous one had no messages, so "${dropped}" was not saved`
				: "New session started",
		);
	} catch (error) {
		if (error instanceof SessionNameError)
			return refused(`${error.message} Usage: /new [name-for-the-current-session]`);
		return refused(`Failed to create session: ${errorMessage(error)}`);
	}
}

export async function clone(bridge: Bridge): Promise<Outcome> {
	const leafId = bridge.session.sessionManager.getLeafId();
	if (!leafId) return ranStatus("clone", "Nothing to clone yet");
	const result = await bridge.expect("fork", () => bridge.runtime.fork(leafId, { position: "at" }));
	return ranStatus("clone", result.cancelled ? "Clone cancelled." : "Cloned to new session");
}

/** `/compact [instructions]`: runs in the background (its progress and result arrive on the stream). */
export function compact(bridge: Bridge, args: string): Outcome {
	const session = bridge.session;
	const customInstructions = args.trim() || undefined;
	if (!session.sessionManager.getBranch().some((entry) => entry.type === "message"))
		return ranStatus("compact", "Nothing to compact yet.");
	bridge.run(async () => {
		// Compacting needs an idle session: a running reply finishes first, as in the Node UI.
		if (session.isStreaming) await session.settled();
		try {
			await bridge.port.invoke("compact", { customInstructions });
		} catch (error) {
			// Compaction failures are published on the stream; only a refusal to start is reported here.
			bridge.notice(errorMessage(error), "warning");
		}
	});
	return session.isStreaming ? ranStatus("compact", "Compaction will run after this turn finishes.") : ran("compact");
}

/** `/export [path]`: HTML at the host's path, or the format the path names (`.jsonl`). */
export async function exportSession(bridge: Bridge, text: string): Promise<Outcome> {
	const outputPath = getPathCommandArgument(text, "/export");
	if (!bridge.session.sessionManager.isPersisted())
		return ran("export", "Nothing to export yet: send a message first.");
	try {
		const path = outputPath?.endsWith(".jsonl")
			? bridge.port.invoke("exportToJsonl", outputPath)
			: await bridge.port.invoke("exportToHtml", outputPath, { themeName: theme.name });
		return ranStatus("export", `Session exported to: ${path}`);
	} catch (error) {
		return refused(`Failed to export session: ${errorMessage(error)}`);
	}
}

/** `/reload`: refused while a reply streams or compaction runs, as in the Node UI; then every host frame again. */
export async function reload(bridge: Bridge): Promise<Outcome> {
	const session = bridge.session;
	if (session.isStreaming) return refused("Wait for the current response to finish before reloading.");
	if (session.isCompacting) return refused("Wait for compaction to finish before reloading.");
	bridge.resetFeatureUi();
	try {
		await bridge.port.invoke("reload");
	} catch (error) {
		return refused(`Reload failed: ${errorMessage(error)}`);
	}
	bridge.afterReload();
	const modelsJsonError = session.modelRuntime.getError();
	if (modelsJsonError) bridge.notice(`models.json error: ${modelsJsonError}`, "error");
	return ranStatus("reload", "Reloaded keybindings, features, skills, prompts, themes, and context files");
}

/** `/quit`: the native check asks first; without one, a running reply is confirmed before it is stopped. */
export async function quit(bridge: Bridge): Promise<Outcome> {
	const session = bridge.session;
	const runner = session.featureHost;
	const guarded = runner.hasHandlers("session_before_quit");
	if (guarded && (await runner.emit({ type: "session_before_quit" }))?.cancel)
		return ranStatus("quit", "Still running: quit cancelled.");
	if (!guarded && session.isStreaming && !(await bridge.ui.ui.confirm("Quit", "Stop the running reply and quit?")))
		return ranStatus("quit", "Quit cancelled.");
	return { kind: "exit" };
}
