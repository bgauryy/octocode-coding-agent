/**
 * The UI context handed to features, and feature notifications and errors.
 */

import { Spacer } from "@octocodeai/octocode-tui";
import type { SessionUI } from "../../../core/features/index.ts";
import { getThemeByName, Theme, theme } from "../../../theme/theme.ts";
import { isCancelledText } from "../../../octocode/shared/commands.ts";
import { countProblem, noticeLine } from "./display.ts";
import { askInTerminal } from "./ask-dialog.ts";
import type { InteractiveModeHost } from "./host.ts";
import { terminalDiagnosticLines } from "../terminal-diagnostics.ts";
import { pickSession } from "./session-picker.ts";

/** Interactive-mode members used by the feature UI context. */
type SessionUIHost = Pick<
	InteractiveModeHost,
	| "addFeatureTerminalInputListener"
	| "autocompleteProviderWrappers"
	| "chatContainer"
	| "createSessionUI"
	| "defaultEditor"
	| "editor"
	| "editorChangeListeners"
	| "editorComponentFactory"
	| "keybindings"
	| "restoreQueuedMessagesToEditor"
	| "session"
	| "sessionManager"
	| "setCustomEditorComponent"
	| "renderer"
	| "setFeatureFooter"
	| "setFeatureHeader"
	| "setFeatureStatus"
	| "setFeatureWidget"
	| "setWorkingIndicator"
	| "settingsManager"
	| "setupAutocompleteProvider"
	| "showError"
	| "showConfirmDialog"
	| "showCustomDialog"
	| "showEditorDialog"
	| "showInputDialog"
	| "showSelectorDialog"
	| "showStatus"
	| "showWarning"
	| "themeController"
	| "uiStore"
	| "ui"
>;

export function createSessionUI(host: SessionUIHost): SessionUI {
	return {
		ask: askInTerminal(host),
		select: (title, options, opts) => host.showSelectorDialog(title, options, opts),
		confirm: (title, message, opts) => host.showConfirmDialog(title, message, opts),
		input: (title, placeholder, opts) => host.showInputDialog(title, placeholder, opts),
		notify: (message, type, warning) => {
			// A filed warning is listed by the startup summary / /warnings instead of being printed.
			if (!warning) showNotify(host, message, type);
		},
		onTerminalInput: (handler) => host.addFeatureTerminalInputListener(handler),
		setStatus: (key, text, tone) => host.setFeatureStatus(key, text, tone),
		setWorkingMessage: (message) => host.uiStore.getState().setWorkingMessage(message),
		setWorkingIndicator: (options) => host.setWorkingIndicator(options),
		setWidget: (key, content, options) => host.setFeatureWidget(key, content, options),
		setFooter: (factory) => host.setFeatureFooter(factory),
		setHeader: (factory) => host.setFeatureHeader(factory),
		setTitle: (title) => host.ui.terminal.setTitle(title),
		terminalDiagnostics: () => terminalDiagnosticLines(host),
		custom: (factory, options) => host.showCustomDialog(factory, options),
		pickSession: (options) => pickSession(host, options),
		setEditorText: (text) => host.editor.setText(text),
		editor: (title, prefill, opts) => host.showEditorDialog(title, prefill, opts),
		addAutocompleteProvider: (factory) => {
			host.autocompleteProviderWrappers.push(factory);
			host.setupAutocompleteProvider();
		},
		onEditorChange: (handler) => {
			host.editorChangeListeners.add(handler);
			return () => host.editorChangeListeners.delete(handler);
		},
		setEditorSuggestion: (text) => host.editor.setInlineSuggestion?.(text),
		setEditorComponent: (factory) => host.setCustomEditorComponent(factory),
		getEditorComponent: () => host.editorComponentFactory,
		get theme() {
			return theme;
		},
		getTheme: (name) => getThemeByName(name),
		setTheme: (themeOrName) => {
			if (themeOrName instanceof Theme) {
				return host.themeController.setThemeInstance(themeOrName);
			}
			const result = host.themeController.setThemeName(themeOrName);
			if (result.success) {
				if (host.settingsManager.getTheme() !== themeOrName) {
					host.settingsManager.setTheme(themeOrName);
				}
			}
			return result;
		},
	};
}

/**
 * Show a notification for features.
 */
function showNotify(host: SessionUIHost, message: string, type?: "info" | "warning" | "error"): void {
	if (type === "error") {
		host.showError(message);
	} else if (type === "warning") {
		host.showWarning(message);
	} else {
		// A declined confirmation is no success either: the command's next-step hint stays out.
		if (isCancelledText(message)) countProblem(host);
		const { view } = host.uiStore.getState();
		host.chatContainer.addChild(new Spacer(1));
		host.chatContainer.addChild(noticeLine("info", message, view.outputPad, view.toolsExpanded));
		host.ui.requestRender();
	}
}

/**
 * Show a feature error in the UI.
 */
export function showFeatureError(host: SessionUIHost, source: string, error: string, stack?: string): void {
	const detail = stack?.split("\n").slice(1).join("\n");
	const message = [`Feature "${source}" error: ${error}`, detail].filter(Boolean).join("\n");
	host.showError(message);
}
