import type { ConfigSnapshot } from "@octocodeai/octocode-contracts/config";

/** What the terminal says after "Set as default provider": the pinned model that setting the provider replaced, if any. */
export function defaultProviderNotice(provider: string, before: ConfigSnapshot | undefined): string {
	const row = before?.providers.find((entry) => entry.provider === provider);
	const value = (key: string) => before?.settings.find((setting) => setting.key === key)?.value;
	const pinnedProvider = value("defaultProvider");
	const pinnedModel = value("defaultModel");
	const replaced =
		typeof pinnedProvider === "string" && typeof pinnedModel === "string"
			? ` It replaced the pinned default model ${pinnedProvider}/${pinnedModel}.`
			: "";
	return `Saved global default provider: ${row?.name ?? provider}. New chats use its preferred model.${replaced}`;
}
