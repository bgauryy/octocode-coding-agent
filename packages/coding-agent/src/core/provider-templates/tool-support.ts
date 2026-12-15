import { withTimeoutSignal } from "@octocodeai/octocode-common/abort";
import type { ModelsJsonModel } from "../model-config.ts";
import type { ProviderTemplate } from "./templates.ts";

const PROBE_TIMEOUT_MS = 5000;

/**
 * Whether an Ollama server reports tool calling for a model, from the capabilities of `/api/show`. `host` is the
 * OpenAI-compatible base URL (`http://localhost:11434/v1`); the native API lives at the server root. Undefined when the
 * server does not answer or lists no capabilities (an older server): the model is then assumed to work.
 */
export async function ollamaToolSupport(
	host: string,
	model: string,
	fetchFn: typeof fetch = fetch,
): Promise<boolean | undefined> {
	const root = host.replace(/\/+$/, "").replace(/\/v1$/, "");
	try {
		return await withTimeoutSignal(PROBE_TIMEOUT_MS, undefined, async (signal) => {
			const response = await fetchFn(`${root}/api/show`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ model }),
				signal,
			});
			if (!response.ok) return undefined;
			const { capabilities } = (await response.json()) as { capabilities?: unknown };
			if (!Array.isArray(capabilities) || capabilities.length === 0) return undefined;
			return capabilities.includes("tools");
		});
	} catch {
		// An unreachable server or an unreadable answer is "unknown", not "no tools": the first turn reports a real problem.
		return undefined;
	}
}

/** The entries with `tools: false` on each model the probe found without tool calling; other entries are unchanged. */
export function withToolSupport(
	entries: readonly ModelsJsonModel[],
	support: ReadonlyMap<string, boolean | undefined>,
): ModelsJsonModel[] {
	return entries.map((entry) => (support.get(entry.id) === false ? { ...entry, tools: false } : entry));
}

/**
 * The entries flagged `tools: false` where the template's server can say so: Ollama reports it per model. Other
 * templates have no probe, so their entries are unchanged.
 */
export async function probeTemplateToolSupport(
	template: ProviderTemplate,
	host: string,
	entries: readonly ModelsJsonModel[],
	fetchFn?: typeof fetch,
): Promise<ModelsJsonModel[]> {
	if (template.id !== "ollama") return [...entries];
	const found = await Promise.all(
		entries.map(async (entry) => [entry.id, await ollamaToolSupport(host, entry.id, fetchFn)] as const),
	);
	return withToolSupport(entries, new Map(found));
}
