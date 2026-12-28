import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { getApplicationPort } from "../../../core/application/index.ts";
import { keepDefaultInScope } from "../../../core/agent-session/model-default.ts";
import { applyProviderVisibility, isModelHidden, setProviderHiddenModels } from "../../../core/provider-models.ts";
import { noticeDisabledProvider } from "../../../core/provider-sources/notice.ts";
import type { AgentSession } from "../../../core/agent-session.ts";

type DefaultSettings = Pick<
	AgentSession["settingsManager"],
	"getHiddenModels" | "setHiddenModels" | "saveDefaultModelSelection"
> &
	Partial<
		Pick<
			AgentSession["settingsManager"],
			| "getDefaultProvider"
			| "getDefaultModel"
			| "getGlobalSettings"
			| "getProjectSettings"
			| "getDisabledProviders"
			| "isProjectTrusted"
			| "saveEnabledModels"
		>
	>;

export interface DefaultModelHost {
	session: Pick<AgentSession, "modelRuntime"> &
		Partial<Pick<AgentSession, "model" | "setModel" | "setThinkingLevel">> & {
			settingsManager: DefaultSettings;
			scopedModels?: AgentSession["scopedModels"];
			setScopedModels?: AgentSession["setScopedModels"];
		};
	showStatus: (message: string) => void;
	showWarning?: (message: string) => void;
	showError?: (message: string) => void;
	updateAvailableProviderCount: () => void;
}

export interface DefaultSelection {
	provider: string | undefined;
	model: string | undefined;
	fromProject: boolean;
}

/** The effective startup default and whether project settings supply it. */
export function currentDefaultSelection(settings: DefaultSettings): DefaultSelection {
	const project = settings.getProjectSettings?.();
	const fromProject = project?.defaultProvider !== undefined || project?.defaultModel !== undefined;
	return {
		provider: settings.getDefaultProvider?.(),
		model: settings.getDefaultModel?.(),
		fromProject,
	};
}

/** Whether `provider/modelId` is the effective pinned startup default. */
export function isCurrentDefaultModel(settings: DefaultSettings, provider: string, modelId: string): boolean {
	const current = currentDefaultSelection(settings);
	return current.provider === provider && current.model === modelId;
}

/** One-line description of the effective startup default for page `facts`. */
export function formatDefaultModelSummary(settings: DefaultSettings): string {
	const current = currentDefaultSelection(settings);
	if (!current.provider) return "automatic";
	const suffix = current.fromProject ? " (project)" : "";
	if (current.model) return `${current.provider}/${current.model}${suffix}`;
	return `${current.provider} (preferred model)${suffix}`;
}

/** Warning when `.octocode/settings.json` overrides a newly saved global default. */
function projectDefaultOverrideWarning(
	settings: DefaultSettings,
	fallbackProvider: string,
	fallbackModel?: string,
): string | undefined {
	const project = settings.getProjectSettings?.();
	if (project?.defaultProvider === undefined && project?.defaultModel === undefined) return undefined;
	const provider = project.defaultProvider ?? fallbackProvider;
	const model = project.defaultModel ?? fallbackModel;
	const label = model ? `${provider}/${model}` : `${provider} (preferred model)`;
	return `This project's default (${label}) takes precedence here; run /model --set-default --local to update it.`;
}

/** Unhide `provider/modelId` if it is currently hidden so the new startup default is usable. */
function unhideModelIfNeeded(host: DefaultModelHost, provider: string, modelId: string): boolean {
	const { modelRuntime: runtime, settingsManager } = host.session;
	const hidden = settingsManager.getHiddenModels();
	if (!isModelHidden(hidden, provider, modelId)) return false;
	const remaining = (hidden[provider] ?? []).filter((entry) => entry !== modelId);
	setProviderHiddenModels(settingsManager, provider, remaining);
	applyProviderVisibility(runtime, settingsManager as AgentSession["settingsManager"]);
	noticeDisabledProvider(host.session as AgentSession);
	return true;
}

/**
 * Save `provider/modelId` as the global startup default from `/models` or `/providers`:
 * - turns the model back on if it was hidden so new chats can actually use it
 * - keeps it in a non-empty global `enabledModels` shortcut list so startup does not skip it
 * - refreshes session facts and model picker badges immediately
 */
export async function saveGlobalDefaultModel(
	host: DefaultModelHost,
	provider: string,
	modelId: string,
): Promise<{ unhidden: boolean; projectOverride?: string }> {
	const { settingsManager, modelRuntime } = host.session;
	const unhidden = unhideModelIfNeeded(host, provider, modelId);
	const resolved = modelRuntime.getModel?.(provider, modelId);
	const globalPatterns = settingsManager.getGlobalSettings?.().enabledModels;
	const enabledModels = resolved
		? keepDefaultInScope(host.session.scopedModels, host.session.setScopedModels, globalPatterns, resolved)
		: undefined;
	await (enabledModels
		? settingsManager.saveDefaultModelSelection(provider, modelId, { enabledModels })
		: settingsManager.saveDefaultModelSelection(provider, modelId));
	host.updateAvailableProviderCount();
	const projectOverride = projectDefaultOverrideWarning(settingsManager, provider, modelId);
	const note = unhidden ? " Turned it back on so new chats can use it." : "";
	host.showStatus(`Saved global default model: ${provider}/${modelId}.${note}`);
	if (projectOverride) host.showWarning?.(projectOverride);
	return { unhidden, projectOverride };
}

/**
 * Save `provider/modelId` as this project's startup default (a trusted project only), turning it back on when hidden and
 * keeping it in a non-empty global `enabledModels` list, as the global default does.
 */
export async function saveProjectDefaultModel(
	host: DefaultModelHost,
	provider: string,
	modelId: string,
): Promise<{ unhidden: boolean }> {
	const { settingsManager, modelRuntime } = host.session;
	if (settingsManager.isProjectTrusted?.() === false)
		throw new Error("This folder is not trusted: trust it with /trust before saving a project default.");
	const unhidden = unhideModelIfNeeded(host, provider, modelId);
	const resolved = modelRuntime.getModel?.(provider, modelId);
	const globalPatterns = settingsManager.getGlobalSettings?.().enabledModels;
	const enabledModels = resolved
		? keepDefaultInScope(host.session.scopedModels, host.session.setScopedModels, globalPatterns, resolved)
		: undefined;
	await settingsManager.saveDefaultModelSelection(provider, modelId, { scope: "project" });
	if (enabledModels) await settingsManager.saveEnabledModels?.(enabledModels);
	host.updateAvailableProviderCount();
	const note = unhidden ? " Turned it back on so new chats can use it." : "";
	host.showStatus(`Saved project default model: ${provider}/${modelId}.${note}`);
	return { unhidden };
}

/**
 * Save `provider` as the global startup default provider (clearing any pinned model) from `/providers`,
 * and refresh session facts and picker badges immediately.
 */
export async function saveGlobalDefaultProvider(
	host: DefaultModelHost,
	provider: string,
	name: string,
): Promise<{ projectOverride?: string }> {
	const { settingsManager } = host.session;
	const pinnedProvider = settingsManager.getDefaultProvider?.();
	const pinnedModel = settingsManager.getDefaultModel?.();
	await settingsManager.saveDefaultModelSelection(provider, undefined);
	host.updateAvailableProviderCount();
	const replaced =
		pinnedModel !== undefined && pinnedProvider !== undefined
			? ` It replaced the pinned default model ${pinnedProvider}/${pinnedModel}.`
			: "";
	host.showStatus(`Saved global default provider: ${name}. New chats use its preferred model.${replaced}`);
	const projectOverride = projectDefaultOverrideWarning(settingsManager, provider);
	if (projectOverride) host.showWarning?.(projectOverride);
	return { projectOverride };
}

/** Switch the current chat to `provider/modelId` right from `/models` or `/providers`, unhiding it if needed. */
export async function useModelNow(
	host: DefaultModelHost,
	provider: string,
	modelId: string,
	options?: { afterSaveDefault?: boolean },
): Promise<{ switched: boolean; error?: string }> {
	const unhidden = options?.afterSaveDefault ? false : unhideModelIfNeeded(host, provider, modelId);
	const model = host.session.modelRuntime.getModel?.(provider, modelId);
	if (!model) {
		const message = `Model ${provider}/${modelId} is not available.`;
		host.showError?.(message);
		return { switched: false, error: message };
	}
	try {
		if ("subscribe" in host.session && typeof host.session.subscribe === "function") {
			await getApplicationPort(host.session as AgentSession).invoke("setModel", model, { persist: false });
		} else if (typeof host.session.setModel === "function") {
			await host.session.setModel(model, { persist: false });
		} else {
			await getApplicationPort(host.session as AgentSession).invoke("setModel", model, { persist: false });
		}
	} catch (error) {
		const message = errorMessage(error);
		host.showError?.(message);
		return { switched: false, error: message };
	}
	if (!options?.afterSaveDefault) {
		host.updateAvailableProviderCount();
		const note = unhidden ? " Turned it back on." : "";
		host.showStatus(`Model: ${provider}/${modelId}.${note}`);
	}
	return { switched: true };
}

/** Warning shown when the user hides the model currently saved as the startup default. */
export function hiddenDefaultModelWarning(provider: string, modelId: string): string {
	return `${provider}/${modelId} is your default model; new chats will fall back until you turn it back on or set another default.`;
}
