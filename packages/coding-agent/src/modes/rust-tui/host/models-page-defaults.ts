/**
 * The saved defaults `/models` shows and edits per model: the global and project default model, the `enabledModels`
 * shortcut list (Ctrl+P), and the model's own default effort (`modelThinkingLevels`) and working context
 * (`modelContextBudgets`).
 */

import { getSupportedThinkingLevels } from "@octocodeai/octocode-ai/compat";
import type { AgentSession } from "../../../core/agent-session.ts";
import { resolveModelScopeWithDiagnostics } from "../../../core/model-resolver.ts";
import type { ProviderManagerHost } from "./provider-manager-host.ts";

type Settings = AgentSession["settingsManager"];

const key = (provider: string, modelId: string) => `${provider}/${modelId}`;

/** `64k`, `1.5m`, `full`: a context budget as `/context-window` takes it. */
function formatBudget(budget: number | "full"): string {
	if (budget === "full") return "full";
	return budget >= 1_000_000 ? `${budget / 1_000_000}m` : `${Math.round(budget / 1000)}k`;
}

const pair = (provider?: string, model?: string) =>
	provider ? (model ? `${provider}/${model}` : `${provider} (preferred model)`) : undefined;

/** The page's facts: both default models, the default effort and the default working context. */
export function defaultFacts(settings: Settings): { label: string; value: string }[] {
	const global = settings.getGlobalSettings();
	const project = settings.getProjectSettings();
	const projectDefault = pair(project.defaultProvider ?? global.defaultProvider, project.defaultModel);
	return [
		{ label: "Global default", value: pair(global.defaultProvider, global.defaultModel) ?? "automatic" },
		...(project.defaultProvider !== undefined || project.defaultModel !== undefined
			? [{ label: "Project default", value: projectDefault ?? "automatic" }]
			: []),
		{ label: "Default effort", value: settings.getDefaultThinkingLevel() ?? "automatic" },
		{ label: "Default context", value: formatBudget(settings.getContextBudget()) },
	];
}

/**
 * A model row's default marks: `default`, `project default`, `shortcut`, `effort:<level>`, `ctx:<budget>`; a per-model
 * effort or context the project sets ends in ` (local)`.
 */
export function defaultMarks(settings: Settings, provider: string, modelId: string): string[] {
	const global = settings.getGlobalSettings();
	const project = settings.getProjectSettings();
	const entry = key(provider, modelId);
	const effort = settings.getModelThinkingLevel(provider, modelId);
	const budget = settings.getModelContextBudget(provider, modelId);
	const effortLocal = project.modelThinkingLevels?.[entry] !== undefined ? " (local)" : "";
	const budgetLocal = project.modelContextBudgets?.[entry] !== undefined ? " (local)" : "";
	return [
		...(global.defaultProvider === provider && global.defaultModel === modelId ? ["default"] : []),
		...((project.defaultProvider ?? global.defaultProvider) === provider && project.defaultModel === modelId
			? ["project default"]
			: []),
		...(global.enabledModels?.includes(entry) ? ["shortcut"] : []),
		...(effort ? [`effort:${effort}${effortLocal}`] : []),
		...(budget !== undefined ? [`ctx:${formatBudget(budget)}${budgetLocal}`] : []),
	];
}

/** Add or remove `provider/modelId` in the global `enabledModels` list, and the session's Ctrl+P cycle with it. */
export async function toggleShortcut(host: ProviderManagerHost, provider: string, modelId: string): Promise<void> {
	const { session } = host;
	const settings = session.settingsManager;
	const current = settings.getGlobalSettings().enabledModels ?? [];
	const entry = key(provider, modelId);
	const removing = current.includes(entry);
	const next = removing ? current.filter((pattern) => pattern !== entry) : [...current, entry];
	await settings.saveEnabledModels(next.length > 0 ? next : undefined);
	const { scopedModels } =
		next.length > 0 ? await resolveModelScopeWithDiagnostics(next, session.modelRuntime) : { scopedModels: [] };
	session.setScopedModels(scopedModels);
	host.showStatus(`${removing ? "Removed" : "Added"} ${entry} ${removing ? "from" : "to"} the Ctrl+P shortcut list.`);
}

type Scope = "global" | "project";

/** Throw when a project-scoped override is asked for in an untrusted folder, as the project default model does. */
function requireTrustedProject(settings: Settings, scope: Scope, what: string): void {
	if (scope === "project" && !settings.isProjectTrusted())
		throw new Error(`This folder is not trusted: trust it with /trust before saving a project ${what}.`);
}

const scopeLabel = (scope: Scope) => (scope === "project" ? "Project" : "Default");

/** Pick (or clear, with `inherit`) the model's own default effort, globally or for this project. */
export async function pickModelEffort(
	host: ProviderManagerHost,
	provider: string,
	modelId: string,
	scope: Scope = "global",
): Promise<void> {
	const settings = host.session.settingsManager;
	requireTrustedProject(settings, scope, "model effort");
	const model = host.session.modelRuntime.getModel(provider, modelId);
	const levels = model ? getSupportedThinkingLevels(model) : [];
	if (levels.length === 0) {
		host.showStatus(`${key(provider, modelId)} has no selectable effort.`);
		return;
	}
	const inherit = "inherit (use the default effort)";
	const title = `${scopeLabel(scope)} effort for ${key(provider, modelId)}`;
	const choice = await host.showSelectorDialog(title, [...levels, inherit]);
	if (!choice) return;
	const level = levels.find((candidate) => candidate === choice);
	if (level) {
		settings.setModelThinkingLevel(provider, modelId, level, scope);
		if (host.session.model?.provider === provider && host.session.model?.id === modelId) {
			host.session.setThinkingLevel?.(level);
		}
	} else {
		settings.removeModelThinkingLevel(provider, modelId, scope);
	}
	host.showStatus(`${title}: ${choice === inherit ? "inherited" : choice}.`);
}

const CONTEXT_CHOICES: readonly [string, number | "full"][] = [
	["64k", 64_000],
	["128k", 128_000],
	["200k", 200_000],
	["300k", 300_000],
	["500k", 500_000],
	["1m", 1_000_000],
	["full", "full"],
];

/**
 * Pick (or clear, with `inherit`) the model's own default working context, globally or for this project; the current
 * chat follows it at once.
 */
export async function pickModelContext(
	host: ProviderManagerHost,
	provider: string,
	modelId: string,
	scope: Scope = "global",
): Promise<void> {
	const { session } = host;
	requireTrustedProject(session.settingsManager, scope, "model context");
	const model = session.modelRuntime.getModel(provider, modelId);
	const capacity =
		typeof model?.contextWindow === "number" && model.contextWindow > 0 ? model.contextWindow : undefined;
	const offered = capacity
		? CONTEXT_CHOICES.filter(([, value]) => value === "full" || value < capacity)
		: CONTEXT_CHOICES;
	const inherit = "inherit (use the default context)";
	const labels = [...offered.map(([label]) => label), inherit];
	const title = `${scopeLabel(scope)} context for ${key(provider, modelId)}`;
	const choice = await host.showSelectorDialog(title, labels);
	if (!choice) return;
	const budget = offered.find(([label]) => label === choice)?.[1];
	if (budget === undefined) session.settingsManager.removeModelContextBudget(provider, modelId, scope);
	else session.settingsManager.setModelContextBudget(provider, modelId, budget, scope);
	if (session.model?.provider === provider && session.model.id === modelId) session.reapplyContextBudget();
	host.showStatus(`${title}: ${budget === undefined ? "inherited" : choice}.`);
}
