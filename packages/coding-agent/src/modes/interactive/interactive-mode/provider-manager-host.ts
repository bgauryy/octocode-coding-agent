import type { PageView } from "../../../core/features/types/ui.ts";
import type { PageChoice } from "../../../octocode/shared/page.ts";
import type { AuthSelectorProvider } from "../components/oauth-selector.ts";
import type { InteractiveModeHost } from "./host.ts";

/**
 * Screens a host that does not draw Node components serves itself: the terminal client shows a page and a provider
 * chooser as its own dialogs. Absent, the Node selectors are used.
 */
export interface ProviderScreens {
	/** `closesOn`: keys that close the page and go to the prompt, as `showPage` documents. */
	showManagePage?(view: PageView, closesOn?: { test(data: string): boolean }): Promise<PageChoice | undefined>;
	chooseProvider?(
		mode: "sign-in" | "logout",
		providers: readonly AuthSelectorProvider[],
		query?: string,
	): Promise<string | undefined>;
}

/** The interactive-mode members the provider manager and the Pi provider list call. */
export type ProviderManagerHost = ProviderScreens &
	Pick<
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
