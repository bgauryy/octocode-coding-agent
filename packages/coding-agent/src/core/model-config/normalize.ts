import { isRecord } from "@octocodeai/octocode-contracts/guards";

function normalizeModelEntry(model: unknown): unknown {
	if (!isRecord(model)) return model;
	if (!Object.hasOwn(model, "contextWindow")) {
		const altWindow =
			typeof model.contextLength === "number" && model.contextLength > 0
				? model.contextLength
				: typeof model.maxInputTokens === "number" && model.maxInputTokens > 0
					? model.maxInputTokens
					: undefined;
		if (altWindow !== undefined) {
			model.contextWindow = altWindow;
			delete model.contextLength;
			delete model.maxInputTokens;
		}
	}
	if (!Object.hasOwn(model, "maxTokens") && typeof model.maxOutputTokens === "number" && model.maxOutputTokens > 0) {
		model.maxTokens = model.maxOutputTokens;
		delete model.maxOutputTokens;
	}
	if (!Object.hasOwn(model, "input") && (model.vision === true || model.supportsImages === true)) {
		model.input = ["text", "image"];
		delete model.vision;
		delete model.supportsImages;
	}
	return model;
}

const BARE_ENV_NAME = /^[A-Z][A-Z0-9_]*_[A-Z0-9_]*$/;

/**
 * Pi reads an `apiKey` that names a set environment variable as that variable; Octocode's own files take it literally.
 * Rewrites it as `$NAME` in a Pi file's document, after `normalizeProviders`.
 */
export function expandPiKeyNames(document: unknown, env: NodeJS.ProcessEnv = process.env): void {
	if (!isRecord(document) || !isRecord(document.providers)) return;
	for (const provider of Object.values(document.providers)) {
		if (!isRecord(provider) || typeof provider.apiKey !== "string") continue;
		if (BARE_ENV_NAME.test(provider.apiKey) && env[provider.apiKey]) provider.apiKey = `$${provider.apiKey}`;
	}
}

/** Expand the file's compact and Pi/OpenCode notation in place before schema, endpoint and credential checks.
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
		} else if (!Object.hasOwn(provider, "baseUrl")) {
			if (typeof provider.url === "string" && provider.url) {
				provider.baseUrl = provider.url;
				delete provider.url;
			} else if (typeof provider.endpoint === "string" && provider.endpoint) {
				provider.baseUrl = provider.endpoint;
				delete provider.endpoint;
			}
		}
		if (!Object.hasOwn(provider, "api") && typeof provider.type === "string" && provider.type) {
			provider.api = provider.type;
			delete provider.type;
		}
		const models = provider.models;
		if (Array.isArray(models)) {
			provider.models = models.map((model) => (typeof model === "string" ? { id: model } : normalizeModelEntry(model)));
		} else if (isRecord(models)) {
			const entries = [];
			for (const [modelId, definition] of Object.entries(models)) {
				if (!isRecord(definition)) return `providers.${id}.models: each model ID needs an object`;
				if (Object.hasOwn(definition, "id") && definition.id !== modelId)
					return `providers.${id}.models: model ID disagrees with its map key`;
				entries.push(normalizeModelEntry({ ...definition, id: modelId }));
			}
			provider.models = entries;
		}
	}
}
