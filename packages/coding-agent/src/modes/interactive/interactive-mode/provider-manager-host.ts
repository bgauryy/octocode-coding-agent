import type { InteractiveModeHost } from "./host.ts";

/** The interactive-mode members the provider manager and the Pi provider list call. */
export type ProviderManagerHost = Pick<
	InteractiveModeHost,
	| "session"
	| "getLoginProviderOptions"
	| "showSelector"
	| "showSelectorDialog"
	| "showInputDialog"
	| "showSecretDialog"
	| "showLoginDialog"
	| "showApiKeyLoginDialog"
	| "showAmbientAuthDialog"
	| "showModelSelector"
	| "showModelsSelector"
	| "handleThinkingCommand"
	| "showStatus"
	| "showError"
	| "showWarning"
	| "updateAvailableProviderCount"
	| "ui"
>;
