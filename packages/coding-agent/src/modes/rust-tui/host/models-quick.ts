/**
 * `/models <model> [--local]` and `/models --set-default [--local]`: save a model as the global (or this project's)
 * default without opening the page, turning it back on when hidden and keeping it in the Ctrl+P list, then use it in
 * this chat.
 */

import { resolveModelReference } from "../../../core/model-resolver/reference.ts";
import { saveGlobalDefaultModel, saveProjectDefaultModel, useModelNow } from "./default-model.ts";
import type { ProviderManagerHost } from "./provider-manager-host.ts";

/** Words `/models` takes; the rest name the model. */
export function parseModelsArgs(args: string): { scope: "global" | "project"; reference: string } {
	const words = args.trim().split(/\s+/).filter(Boolean);
	const flags = new Set(["--set-default", "--default", "--local", "--project"]);
	return {
		scope: words.some((word) => word === "--local" || word === "--project") ? "project" : "global",
		reference: words.filter((word) => !flags.has(word)).join(" "),
	};
}

/** Resolve, save and switch; throws a message for a model it cannot name or save. */
export async function saveModelsDefault(host: ProviderManagerHost, args: string): Promise<void> {
	const { scope, reference } = parseModelsArgs(args);
	const runtime = host.session.modelRuntime;
	let provider: string;
	let modelId: string;
	if (!reference) {
		const current = host.session.model;
		if (!current) throw new Error("No model is selected yet: name one, as in /models anthropic/claude-opus-4-5.");
		({ provider, id: modelId } = current);
	} else {
		const result = resolveModelReference(
			{ text: reference, thinkingSuffix: "none", fuzzy: true },
			[...runtime.getModels()],
			(name) => runtime.hasConfiguredAuth(name),
		);
		if (result.status === "ambiguous")
			throw new Error(
				`"${reference}" matches ${result.candidates
					.slice(0, 5)
					.map((model) => `${model.provider}/${model.id}`)
					.join(", ")}${result.candidates.length > 5 ? ", …" : ""}. Name one as provider/model.`,
			);
		if (result.status !== "resolved") throw new Error(`No model matches "${reference}". /models lists them.`);
		({ provider, id: modelId } = result.model);
	}
	if (scope === "project") await saveProjectDefaultModel(host, provider, modelId);
	else await saveGlobalDefaultModel(host, provider, modelId);
	const current = host.session.model;
	if (current?.provider !== provider || current.id !== modelId) await useModelNow(host, provider, modelId);
}
