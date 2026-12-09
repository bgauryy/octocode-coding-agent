/**
 * Fake InteractiveMode hosts for tests that drive one collaborator module directly. Like the mode's own host, the
 * fake gets every module-backed method, except the ones the test defines on it.
 */

import { createStore } from "zustand/vanilla";
import type { InteractiveModeHost } from "../src/modes/rust-tui/host/host.ts";
import { createInteractiveModeControllers } from "../src/modes/rust-tui/host/host-controllers.ts";
import * as autocomplete from "../src/modes/rust-tui/host/autocomplete.ts";
import * as display from "../src/modes/rust-tui/host/display.ts";
import * as infoCommands from "../src/modes/rust-tui/host/info-commands.ts";
import * as loginDialogs from "../src/modes/rust-tui/host/login-dialogs.ts";
import * as loginFlow from "../src/modes/rust-tui/host/login-flow.ts";
import * as sessionNavigation from "../src/modes/rust-tui/host/session-navigation.ts";
import type { CompactionQueuedMessage } from "../src/modes/rust-tui/host/types.ts";
import { getEditorSlot } from "../src/modes/rust-tui/host/dialog-slot.ts";
import { createUiStore } from "../src/modes/rust-tui/host/state/store.ts";

/** A stand-in for the application service's state source, fed from a fake session's queues by `sync`. */
export function fakeQueueService(session: {
	getSteeringMessages(): string[];
	getFollowUpMessages(): string[];
	isCompacting?: boolean;
}) {
	const store = createStore<{ steering: string[]; followUp: string[]; status: "idle" | "compacting" }>()(() => ({
		steering: [],
		followUp: [],
		status: "idle",
	}));
	const source = {
		getState: () => store.getState() as never,
		subscribe: (l: () => void) => store.subscribe(() => l()),
	};
	const sync = () =>
		store.setState({
			steering: session.getSteeringMessages(),
			followUp: session.getFollowUpMessages(),
			status: session.isCompacting ? "compacting" : "idle",
		});
	return { source, sync };
}

/** A UI store whose queue slice already holds `compaction` messages. */
export function heldStore(compaction: CompactionQueuedMessage[] = []) {
	return createUiStore({ queue: { compaction } });
}

/** The host methods whose implementations the Rust terminal host still runs, each taking the host first. */
const interactiveModeMethodImplementations: Record<string, unknown> = {
	applyFullscreenScrollbarSetting: display.applyFullscreenScrollbarSetting,
	clearEditor: display.clearEditor,
	completeProviderAuthentication: loginDialogs.completeProviderAuthentication,
	createBaseAutocompleteProvider: autocomplete.createBaseAutocompleteProvider,
	ensurePngTranscoder: display.ensurePngTranscoder,
	getLoginProviderOptions: loginFlow.getLoginProviderOptions,
	getMarkdownThemeWithSettings: display.getMarkdownThemeWithSettings,
	getMarkdownTransformers: display.getMarkdownTransformers,
	getRegisteredToolDefinition: display.getRegisteredToolDefinition,
	getSlashCommands: autocomplete.getSlashCommands,
	getStartupExpansionState: display.getStartupExpansionState,
	handleChangelogCommand: infoCommands.handleChangelogCommand,
	handleCloneCommand: sessionNavigation.handleCloneCommand,
	handleDebugCommand: infoCommands.handleDebugCommand,
	handleHotkeysCommand: infoCommands.handleHotkeysCommand,
	handleProvidersCommand: loginFlow.handleProvidersCommand,
	handleResumeSession: sessionNavigation.handleResumeSession,
	handleSessionCommand: infoCommands.handleSessionCommand,
	setupAutocompleteProvider: autocomplete.setupAutocompleteProvider,
	shouldShowStartupDetails: display.shouldShowStartupDetails,
	shouldShowStartupHeader: display.shouldShowStartupHeader,
	showAmbientAuthDialog: loginDialogs.showAmbientAuthDialog,
	showApiKeyLoginDialog: loginDialogs.showApiKeyLoginDialog,
	showError: display.showError,
	showLoginDialog: loginDialogs.showLoginDialog,
	showOAuthSelector: loginFlow.showOAuthSelector,
	showSecretDialog: loginDialogs.showSecretDialog,
	showSessionSelector: sessionNavigation.showSessionSelector,
	showTreeSelector: sessionNavigation.showTreeSelector,
	showUserMessageSelector: sessionNavigation.showUserMessageSelector,
	showWarning: display.showWarning,
};

/**
 * Adds the missing host methods to `fake`, and a UI store when it has none (the mode's host always has one), and
 * returns it typed as a host.
 */
export function createFakeHost<T extends object>(fake: T): T & InteractiveModeHost {
	if (!("uiStore" in fake)) Object.assign(fake, { uiStore: createUiStore() });
	const methods = fake as Record<string, unknown>;
	for (const [name, implementation] of Object.entries(interactiveModeMethodImplementations)) {
		if (name in fake) continue;
		const call = implementation as (host: T, ...args: unknown[]) => unknown;
		methods[name] = (...args: unknown[]) => call(fake, ...args);
	}
	if (!("controllers" in fake)) {
		methods.controllers = createInteractiveModeControllers(fake as unknown as InteractiveModeHost);
	}
	return fake as T & InteractiveModeHost;
}

/** The editor slot of a minimal host that owns `editorContainer`, `editor` and `ui`, for tests of one slot user. */
export function editorSlotFor(parts: { editorContainer: object; editor: object; ui: object }) {
	return getEditorSlot(
		createFakeHost({ ...parts, activeSelectorDispose: undefined, programStatus: undefined, session: {} }),
	);
}
