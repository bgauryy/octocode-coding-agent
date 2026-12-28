import type { ApplicationThinkingLevel } from "@octocodeai/octocode-contracts";
import { setProviderEnabled } from "../../provider-enabled.ts";
import type { ApplicationSession } from "../session-port.ts";

/**
 * What the model commands call: the session methods RPC `set_model` and `set_thinking_level` call. Optional so a session
 * without them (a fixture) still runs the other commands; a model command then fails.
 */
export type ModelCommandSession = Partial<
	Pick<
		ApplicationSession,
		| "model"
		| "modelRuntime"
		| "setModel"
		| "setThinkingLevel"
		| "getAvailableThinkingLevels"
		| "thinkingLevel"
		| "settingsManager"
	>
>;

/**
 * Switch to an available model, as RPC `set_model` does; one of a provider that is turned off turns it on first. A
 * model without credentials, or one the session does not list, fails the command.
 */
export async function selectModel(
	session: ModelCommandSession,
	provider: string,
	modelId: string,
	{ persist, scope }: { persist?: boolean; scope?: "global" | "project" } = {},
): Promise<void> {
	const runtime = session.modelRuntime;
	if (!runtime || !session.setModel) throw new Error("This session cannot switch models");
	const available = () =>
		runtime.getAvailableSnapshot().find((item) => item.provider === provider && item.id === modelId);
	let model = available();
	if (!model && runtime.getModel(provider, modelId)) {
		if (!runtime.hasConfiguredAuth(provider))
			throw new Error(
				`Provider "${provider}" needs credentials before "${modelId}" can run. Run /providers or /models to configure its API key.`,
			);
		// Picking a model of a provider that is turned off turns the provider on.
		if (session.settingsManager && runtime.isProviderDisabled(provider)) {
			setProviderEnabled({ settingsManager: session.settingsManager, modelRuntime: runtime }, provider, true);
			model = available();
		}
	}
	if (!model) throw new Error(`Model not found: ${provider}/${modelId}. Choose one the session lists.`);
	await session.setModel(model, { ...(persist ? { persist: true } : {}), ...(scope ? { scope } : {}) });
}

/**
 * Ask for a thinking level, as RPC `set_thinking_level` does: the session clamps it to the levels the current model
 * accepts. A model without thinking control fails the command instead of ignoring it. `persist` also saves the level:
 * as the global default (`scope` absent or `"global"`), this trusted project's default (`"project"`) or the current
 * model's default (`"model"`, the level the model runs at).
 */
export function selectThinking(
	session: ModelCommandSession,
	level: ApplicationThinkingLevel,
	{ persist, scope }: { persist?: boolean; scope?: "global" | "project" | "model" } = {},
): void {
	const model = session.model;
	if (!session.setThinkingLevel) throw new Error("This session cannot change its thinking level");
	if (model && session.getAvailableThinkingLevels?.().length === 0)
		throw new Error(`${model.provider}/${model.id} has no thinking levels`);
	if (!persist || !scope || scope === "global") {
		session.setThinkingLevel(level, persist ? { persist: true } : {});
		return;
	}
	const settings = session.settingsManager;
	if (!settings) throw new Error("This session cannot save a default thinking level");
	if (scope === "project" && !settings.isProjectTrusted())
		throw new Error("This folder is not trusted: trust it with /trust before saving a project default.");
	if (scope === "model" && !model) throw new Error("No model is selected yet: choose one with /model first.");
	session.setThinkingLevel(level, {});
	// A project default, like the global one, keeps the level asked for: each model clamps it when selected.
	if (scope === "project") settings.setDefaultThinkingLevel(level, "project");
	else if (model) settings.setModelThinkingLevel(model.provider, model.id, session.thinkingLevel ?? level, "global");
}
