import type { ModelsDevProviderEntry } from "./models-dev-provider-entry.ts";
import { MODELS_DEV_PROVIDERS } from "./models-dev-providers.generated.ts";

export type { ModelsDevProviderEntry };

export { MODELS_DEV_PROVIDERS };

/** Providers a user can add: an adapter speaks their API and a base URL is known, and Octocode does not ship them. */
export function selectableModelsDevProviders(): readonly ModelsDevProviderEntry[] {
	return MODELS_DEV_PROVIDERS.filter((provider) => provider.api && provider.baseUrl && !provider.builtin);
}

/** Providers models.dev lists that no adapter speaks to, each with the reason. */
export function unsupportedModelsDevProviders(): readonly ModelsDevProviderEntry[] {
	return MODELS_DEV_PROVIDERS.filter((provider) => provider.unsupported);
}
