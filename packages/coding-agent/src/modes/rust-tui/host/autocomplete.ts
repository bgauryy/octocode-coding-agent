/**
 * Slash-command autocomplete: built-in, prompt-template, feature and skill commands with their argument completions,
 * and the provider chain features can wrap.
 */

import { type AutocompleteProvider, CombinedAutocompleteProvider } from "@octocodeai/octocode-tui";
import { menuCommands } from "./command-menu.ts";
import type { InteractiveModeHost } from "./host.ts";
import { selectFdPath } from "./state/input-slice.ts";
export { getAutocompleteSourceTag, getSlashCommands, type SlashCommandSource } from "./slash-completions.ts";

/** Interactive-mode members used by the slash-command autocomplete. */
type AutocompleteHost = Pick<
	InteractiveModeHost,
	| "autocompleteProvider"
	| "autocompleteProviderWrappers"
	| "createBaseAutocompleteProvider"
	| "defaultEditor"
	| "editor"
	| "getLoginProviderOptions"
	| "getSlashCommands"
	| "session"
	| "sessionManager"
	| "settingsManager"
	| "skillCommands"
	| "uiStore"
>;

export function createBaseAutocompleteProvider(host: AutocompleteHost): AutocompleteProvider {
	return new CombinedAutocompleteProvider(
		menuCommands(host.getSlashCommands()),
		host.sessionManager.getCwd(),
		selectFdPath(host.uiStore.getState()),
		{ excludeDirs: [".octocode"] },
	);
}

export function setupAutocompleteProvider(host: AutocompleteHost): void {
	let provider = host.createBaseAutocompleteProvider();
	const triggerCharacters: string[] = [];
	for (const wrapProvider of host.autocompleteProviderWrappers) {
		provider = wrapProvider(provider);
		triggerCharacters.push(...(provider.triggerCharacters ?? []));
	}
	if (triggerCharacters.length > 0) {
		provider.triggerCharacters = [...new Set(triggerCharacters)];
	}

	host.autocompleteProvider = provider;
	host.defaultEditor.setAutocompleteProvider(provider);
	if (host.editor !== host.defaultEditor) {
		host.editor.setAutocompleteProvider?.(provider);
	}
}
