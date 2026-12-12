import { isRecord } from "@octocodeai/octocode-contracts/guards";

/** Expand the file's compact notation in place before schema, endpoint and credential checks.
 * Leave malformed values for the schema to diagnose. Never include host or key values in errors.
 */
export function normalizeProviders(document: unknown): string | undefined {
	if (!isRecord(document) || !isRecord(document.providers)) return;
	for (const [id, provider] of Object.entries(document.providers)) {
		if (!isRecord(provider)) continue;
		if (Object.hasOwn(provider, "host")) {
			if (Object.hasOwn(provider, "baseUrl") && provider.host !== provider.baseUrl)
				return `providers.${id}: host and baseUrl disagree`;
			provider.baseUrl = provider.host;
			delete provider.host;
		}
		const models = provider.models;
		if (Array.isArray(models)) {
			provider.models = models.map((model) => (typeof model === "string" ? { id: model } : model));
		} else if (isRecord(models)) {
			const entries = [];
			for (const [modelId, definition] of Object.entries(models)) {
				if (!isRecord(definition)) return `providers.${id}.models: each model ID needs an object`;
				if (Object.hasOwn(definition, "id") && definition.id !== modelId)
					return `providers.${id}.models: model ID disagrees with its map key`;
				entries.push({ ...definition, id: modelId });
			}
			provider.models = entries;
		}
	}
}
