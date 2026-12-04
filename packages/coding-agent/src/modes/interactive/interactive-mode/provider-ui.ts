import { ManagePageComponent, type ManagePageOptions } from "../../../theme/manage-page.ts";
import { confirmAction as confirmChoice, type PageChoice, successNotice } from "../../../octocode/shared/page.ts";
import { type AuthSelectorProvider, OAuthSelectorComponent } from "../components/oauth-selector.ts";
import type { ProviderManagerHost } from "./provider-manager-host.ts";

/**
 * Show a page and resolve with the user's choice, or undefined when they pressed Escape. The page closes first.
 * `closesOn` names keys that close the page as Escape does; the page then hands the key to `onClosed`.
 */
export function showPage(
	host: Pick<ProviderManagerHost, "showSelector" | "ui" | "showManagePage">,
	options: Omit<ManagePageOptions, "onSelect" | "onKey" | "onCancel" | "onInput">,
	closesOn?: { test(data: string): boolean; onClosed(data: string): void },
): Promise<PageChoice | undefined> {
	if (host.showManagePage) return host.showManagePage(options, closesOn);
	return new Promise((resolve) => {
		void host.showSelector((done) => {
			const finish = (choice: PageChoice | undefined) => {
				done();
				resolve(choice);
			};
			const page = new ManagePageComponent({
				viewportRows: () => host.ui.terminal.rows - 1,
				...options,
				onSelect: (id) => finish({ id }),
				onKey: (key, id) => finish({ id, key }),
				onCancel: () => finish(undefined),
				...(closesOn
					? {
							onInput: (data: string) => {
								if (!closesOn.test(data)) return false;
								finish(undefined);
								closesOn.onClosed(data);
								return true;
							},
						}
					: {}),
			});
			return { component: page, focus: page };
		});
	});
}

/** The provider the person picks to sign in to or sign out of, or undefined on Escape; `query` prefills the search. */
export function chooseProvider(
	host: Pick<ProviderManagerHost, "showSelector" | "chooseProvider">,
	mode: "sign-in" | "logout",
	providers: readonly AuthSelectorProvider[],
	query?: string,
): Promise<string | undefined> {
	if (host.chooseProvider) return host.chooseProvider(mode, providers, query);
	return new Promise((resolve) => {
		void host.showSelector((done) => {
			const selector = new OAuthSelectorComponent(
				mode,
				[...providers],
				(providerId) => {
					done();
					resolve(providerId);
				},
				() => {
					done();
					resolve(undefined);
				},
				query,
			);
			return { component: selector, focus: selector };
		});
	});
}

/** The one confirmation (`Cancel` first), asked through the feature selector. */
export function confirmAction(
	host: Pick<ProviderManagerHost, "showSelectorDialog">,
	question: string,
	actions: readonly string[],
): Promise<string | undefined> {
	return confirmChoice((title, options) => host.showSelectorDialog(title, options), question, actions);
}

export { successNotice };
