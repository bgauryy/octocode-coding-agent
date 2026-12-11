/** The /model and /effort commands, model and effort cycling, and the exact-match search, over a `SlashPort`. */

import type { Api, Model } from "@octocodeai/octocode-ai";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import type { ThinkingLevel } from "@octocodeai/octocode-agent-core";
import { getApplicationPort } from "../application/index.ts";
import { isBedrockCandidate, preflightBedrockSelection } from "../bedrock-model-access.ts";
import { findExactModelReferenceMatch } from "../model-resolver.ts";
import { didYouMean, findUnlistedModel } from "../model-resolver/suggestions.ts";
import { refreshModelCatalogs } from "../model-catalog-refresh.ts";
import { DEFAULT_MODEL } from "../session-ops/outcomes.ts";
import { switchCacheNotice } from "../switch-cache-cost.ts";
import type { SlashPort } from "./port.ts";

/**
 * The custom model after the user confirms, "declined" when they refuse, undefined when the text is not an unlisted id
 * under a known provider (nothing to ask).
 */
export async function confirmUnlistedModel(
	host: Pick<SlashPort, "session" | "confirm">,
	text: string,
): Promise<Model<Api> | "declined" | undefined> {
	const unlisted = findUnlistedModel(text, [...host.session.modelRuntime.getModels()]);
	if (!unlisted) return undefined;
	const ok = await host.confirm(
		"Unknown model id",
		`${unlisted.provider} does not list "${unlisted.modelId}", so requests may fail.${didYouMean(unlisted.suggestions)} Select it anyway?`,
	);
	return ok ? unlisted.model : "declined";
}

export function cycleThinkingLevel(host: SlashPort): void {
	const newLevel = getApplicationPort(host.session).invoke("cycleThinkingLevel");
	if (newLevel === undefined) {
		host.showStatus("Current model does not support thinking");
	} else {
		host.modelChanged();
		host.showStatus(`Thinking level: ${newLevel}`);
	}
}

export async function cycleModel(host: SlashPort, direction: "forward" | "backward"): Promise<void> {
	try {
		const result = await getApplicationPort(host.session).invoke("cycleModel", direction);
		if (result === undefined) {
			const msg = host.session.scopedModels.length > 0 ? "Only one model in scope" : "Only one model available";
			host.showStatus(msg);
		} else {
			host.modelChanged();
			const thinkingStr =
				result.model.reasoning && result.thinkingLevel !== "off" ? ` (thinking: ${result.thinkingLevel})` : "";
			host.showStatus(`Switched to ${result.model.name || result.model.id}${thinkingStr}`);
			void host.warnAboutAnthropicSubscriptionAuth(result.model);
		}
	} catch (error) {
		host.showError(errorMessage(error));
	}
}

/** Opens the effort picker without a level; supports `[level] [--set-default]` to save the global default. */
export async function handleThinkingCommand(host: SlashPort, searchTerm?: string): Promise<void> {
	const { session } = host;
	const availableLevels = session.getAvailableThinkingLevels();
	if (availableLevels.length === 0) {
		host.showStatus("This provider manages reasoning for this model. It exposes no selectable effort on this route.");
		return;
	}
	const tokens = (searchTerm ?? "").trim().split(/\s+/).filter(Boolean);
	let persist = false;
	const levelTokens: string[] = [];
	for (const token of tokens) {
		if (token === "--set-default" || token === "--default") persist = true;
		else levelTokens.push(token);
	}
	const levelTerm = levelTokens.join(" ");
	if (!levelTerm) {
		if (persist) {
			selectThinkingLevel(host, session.thinkingLevel, true);
			return;
		}
		const saved = host.settingsManager.getDefaultThinkingLevel();
		if (saved && saved !== session.thinkingLevel)
			host.showStatus(`Saved default thinking level: ${saved}; this session runs at ${session.thinkingLevel}`);
		return host.openThinkingPicker();
	}

	const normalized = levelTerm.toLowerCase();
	const level = availableLevels.find((candidate) => candidate.toLowerCase() === normalized);
	if (!level) {
		// A typed level the model lacks is a usage slip, not a failure: say what this model offers.
		const { model } = session;
		const name = model ? model.name || model.id : "This model";
		host.showWarning(
			availableLevels.length === 1 && availableLevels[0] === "off"
				? `${name} has no reasoning effort to set: its only level is off. /model switches to a model that reasons.`
				: `Unknown thinking level "${levelTerm}". ${name} takes ${availableLevels.join(", ")}.`,
		);
		return;
	}

	selectThinkingLevel(host, level, persist);
}

function selectThinkingLevel(host: SlashPort, level: ThinkingLevel, persist: boolean): void {
	try {
		getApplicationPort(host.session).invoke("setThinkingLevel", level, { persist });
		host.modelChanged();
		const effective = host.session.thinkingLevel;
		const clamped = effective !== level ? ` (this model runs at ${effective})` : "";
		host.showStatus(`${persist ? "Default thinking level" : "Thinking level"}: ${level}${clamped}`);
		const project = persist ? host.settingsManager.getProjectSettings().defaultThinkingLevel : undefined;
		if (project !== undefined && project !== level)
			host.showWarning(
				`This project's defaultThinkingLevel (${project}) takes precedence here; change it with /settings set --local.`,
			);
	} catch (error) {
		host.showError(errorMessage(error));
	}
}

export async function handleModelCommand(host: SlashPort, searchTerm?: string): Promise<void> {
	if (!searchTerm) {
		void host.openModelPicker();
		return;
	}

	// `/model <id> --set-default [--local]`: switch this chat and save it as the global or project default.
	const tokens = searchTerm.trim().split(/\s+/).filter(Boolean);
	let setDefault = false;
	let scope: "global" | "project" = "global";
	const modelTokens: string[] = [];
	for (const token of tokens) {
		if (token === "--set-default" || token === "--default") setDefault = true;
		else if (token === "--local" || token === "--project") scope = "project";
		else modelTokens.push(token);
	}
	const modelTerm = modelTokens.join(" ");
	if (!modelTerm) {
		void host.openModelPicker();
		return;
	}

	let model = await host.findExactModelMatch(modelTerm);
	if (!model) {
		const unlisted = await confirmUnlistedModel(host, modelTerm);
		if (unlisted === "declined") return;
		model = unlisted;
	}
	if (model) {
		const { session } = host;
		try {
			if (isBedrockCandidate(model)) {
				host.showStatus(`Checking Bedrock access for ${model.id}…`);
				const warning = await preflightBedrockSelection(session.modelRuntime, model);
				if (warning) host.showWarning(warning);
			}
			const rewrite = switchCacheNotice(
				session.messages.findLast((message) => message.role === "assistant"),
				session.model,
				model,
			);
			await getApplicationPort(session).invoke("setModel", model, {
				persist: setDefault,
				scope: setDefault ? scope : undefined,
			});
			host.modelChanged();
			host.showStatus(
				setDefault
					? scope === "project"
						? `Project default model: ${model.id}`
						: DEFAULT_MODEL(model.id)
					: `Model: ${model.id}`,
			);
			const project = setDefault && scope === "global" ? host.settingsManager.getProjectSettings() : undefined;
			if (project?.defaultModel !== undefined || project?.defaultProvider !== undefined) {
				const projectLabel = project.defaultModel
					? `${project.defaultProvider ?? model.provider}/${project.defaultModel}`
					: `${project.defaultProvider ?? model.provider} (preferred model)`;
				host.showWarning(
					`This project's default model (${projectLabel}) takes precedence here; run /model --set-default --local to update it.`,
				);
			}
			if (rewrite) host.showWarning(rewrite);
			void host.warnAboutAnthropicSubscriptionAuth(model);
		} catch (error) {
			host.showError(errorMessage(error));
		}
		return;
	}

	// With `--set-default` and no exact match, search only the model term so the flag never matches a model.
	void host.openModelPicker(setDefault ? modelTerm : searchTerm);
}

export async function findExactModelMatch(host: SlashPort, searchTerm: string): Promise<Model<any> | undefined> {
	const cachedModels =
		host.session.scopedModels.length > 0
			? host.session.scopedModels.map((scoped) => scoped.model)
			: [...host.session.modelRuntime.getAvailableSnapshot()];
	const cachedMatch = findExactModelReferenceMatch(searchTerm, cachedModels);
	if (cachedMatch || host.session.scopedModels.length > 0) return cachedMatch;

	host.showStatus("Refreshing model catalogs…");
	const controller = new AbortController();
	let timedOut = false;
	const timeout = setTimeout(() => {
		timedOut = true;
		controller.abort();
	}, 15_000);
	try {
		const result = await refreshModelCatalogs(host.session.modelRuntime, controller.signal);
		if (result.aborted && timedOut) {
			host.showWarning("Model refresh timed out; searching cached models.");
		} else if (result.errors.size > 0) {
			host.showWarning(`Could not refresh ${[...result.errors.keys()].join(", ")}; searching cached models.`);
		}
	} catch (error) {
		host.showWarning(
			timedOut
				? "Model refresh timed out; searching cached models."
				: `Could not refresh model catalogs: ${errorMessage(error)}`,
		);
	} finally {
		clearTimeout(timeout);
	}
	return findExactModelReferenceMatch(searchTerm, [...host.session.modelRuntime.getAvailableSnapshot()]);
}
