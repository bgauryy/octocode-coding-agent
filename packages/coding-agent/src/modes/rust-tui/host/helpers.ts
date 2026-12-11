/**
 * Stateless helpers for InteractiveMode and its collaborator modules.
 */

import { hostChannelFd } from "../host-channel.ts";
import * as fs from "node:fs";
import { type AutocompleteItem, type EditorComponent, fuzzyFilter } from "@octocodeai/octocode-tui";
import { APP_NAME } from "../../../config.ts";
import type { SessionManager } from "../../../core/session-manager.ts";
import { type AuthSelectorProvider, formatAuthSelectorProviderType } from "./components/oauth-selector.ts";

import type { LoginProviderCompletionOption } from "./types.ts";

/**
 * Put `text` before the unsent draft, a blank line between them (an empty draft leaves just `text`), as queued and
 * refused messages return to the editor. The draft keeps its paste markers; an editor that cannot keep them gets its
 * draft expanded, so a marker never stays as literal text.
 */
export function prependToEditorDraft(editor: EditorComponent, text: string): void {
	if (editor.prependText) {
		editor.prependText(text);
		return;
	}
	const draft = editor.getExpandedText?.() ?? editor.getText();
	editor.setText([text, draft].filter((part) => part.trim()).join("\n\n"));
}

function quoteIfNeeded(value: string): string {
	if (value.length > 0 && !/[^a-zA-Z0-9_\-./~:@]/.test(value)) {
		return value;
	}
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function formatResumeCommand(sessionManager: SessionManager): string | undefined {
	if (!process.stdout.isTTY && hostChannelFd() === undefined) return undefined;
	if (!sessionManager.isPersisted()) return undefined;

	const sessionFile = sessionManager.getSessionFile();
	if (!sessionFile || !fs.existsSync(sessionFile)) return undefined;

	const args = [APP_NAME];
	if (!sessionManager.usesDefaultSessionDir()) {
		args.push("--session-dir", quoteIfNeeded(sessionManager.getSessionDir()));
	}
	args.push("--resume", sessionManager.getSessionId());
	return args.join(" ");
}

const AUTH_TYPE_ORDER = { oauth: 0, api_key: 1 } satisfies Record<AuthSelectorProvider["authType"], number>;

export function createFuzzyAutocompleteItems<T>(
	items: T[],
	prefix: string,
	getSearchText: (item: T) => string,
	toAutocompleteItem: (item: T) => AutocompleteItem,
): AutocompleteItem[] | null {
	const filtered = fuzzyFilter(items, prefix, getSearchText);
	if (filtered.length === 0) return null;
	return filtered.map(toAutocompleteItem);
}

export function getLoginProviderCompletionOptions(
	providerOptions: readonly AuthSelectorProvider[],
): LoginProviderCompletionOption[] {
	const byId = new Map<string, LoginProviderCompletionOption>();
	for (const provider of providerOptions) {
		const existing = byId.get(provider.id);
		if (existing) {
			if (!existing.authTypes.includes(provider.authType)) {
				existing.authTypes.push(provider.authType);
				existing.authTypes.sort((a, b) => AUTH_TYPE_ORDER[a] - AUTH_TYPE_ORDER[b]);
			}
			continue;
		}
		byId.set(provider.id, {
			id: provider.id,
			name: provider.name,
			authTypes: [provider.authType],
			subscription: provider.subscription,
		});
	}
	return Array.from(byId.values()).sort((a, b) => a.name.localeCompare(b.name));
}

export function getLoginProviderSearchText(provider: LoginProviderCompletionOption): string {
	const authTypes = provider.authTypes
		.map((authType) => `${authType} ${formatAuthSelectorProviderType(authType, provider.subscription)}`)
		.join(" ");
	return `${provider.id} ${provider.name} ${authTypes}`;
}

export function formatLoginProviderCompletionDescription(provider: LoginProviderCompletionOption): string {
	const authTypes = provider.authTypes
		.map((authType) => formatAuthSelectorProviderType(authType, provider.subscription))
		.join("/");
	return provider.name === provider.id ? authTypes : `${provider.name} · ${authTypes}`;
}
