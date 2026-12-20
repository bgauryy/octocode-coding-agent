/** `/effort` level changes and the saved effort defaults: global, this project's, or one model's. */

import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import type { ThinkingLevel } from "@octocodeai/octocode-agent-core";
import { getApplicationPort } from "../application/index.ts";
import { DEFAULT_THINKING_LEVEL } from "../defaults.ts";
import { assertProjectWritable, type DefaultFlags, defaultTarget } from "./default-flags.ts";
import type { SlashPort } from "./port.ts";

const SESSION_ONLY: DefaultFlags = { persist: false, scope: "global", model: false, rest: [] };

/** The level a new chat on the current model starts at: its saved level, else the default, else the built-in one. */
export function savedThinkingLevel(host: Pick<SlashPort, "session" | "settingsManager">): ThinkingLevel {
	const { model } = host.session;
	const settings = host.settingsManager;
	return (
		(model && settings.getModelThinkingLevel(model.provider, model.id)) ||
		settings.getDefaultThinkingLevel() ||
		DEFAULT_THINKING_LEVEL
	);
}

/** Run this chat at `level` and, with `flags.persist`, save it where the flags say. */
export function selectThinkingLevel(host: SlashPort, level: ThinkingLevel, flags: DefaultFlags = SESSION_ONLY): void {
	try {
		const { session, settingsManager } = host;
		const model = session.model;
		const global = flags.persist && flags.scope === "global" && !flags.model;
		if (flags.persist && flags.scope === "project") assertProjectWritable(settingsManager);
		if (flags.model && !model) throw new Error("No model is selected yet: choose one with /model first.");
		getApplicationPort(session).invoke("setThinkingLevel", level, { persist: global });
		const effective = session.thinkingLevel;
		if (flags.persist && flags.model && model)
			settingsManager.setModelThinkingLevel(model.provider, model.id, effective, flags.scope);
		else if (flags.persist && flags.scope === "project") settingsManager.setDefaultThinkingLevel(level, "project");
		host.modelChanged();
		const clamped = effective !== level ? ` (this model runs at ${effective})` : "";
		const label = global
			? "Default thinking level"
			: flags.persist
				? `Default thinking level (${defaultTarget(flags, model)})`
				: "Thinking level";
		host.showStatus(`${label}: ${flags.model ? effective : level}${clamped}`);
		const project = global ? settingsManager.getProjectSettings().defaultThinkingLevel : undefined;
		if (project !== undefined && project !== level)
			host.showWarning(
				`This project's defaultThinkingLevel (${project}) takes precedence here; change it with /effort ${level} --set-default --local.`,
			);
	} catch (error) {
		host.showError(errorMessage(error));
	}
}

/** `/effort reset --set-default [--local] [--model]`: remove the saved default the flags name. */
export function clearThinkingDefault(host: SlashPort, flags: DefaultFlags): void {
	try {
		const { session, settingsManager } = host;
		const model = session.model;
		if (flags.scope === "project") assertProjectWritable(settingsManager);
		if (flags.model) {
			if (!model) throw new Error("No model is selected yet: choose one with /model first.");
			settingsManager.removeModelThinkingLevel(model.provider, model.id, flags.scope);
		} else settingsManager.setDefaultThinkingLevel(undefined, flags.scope);
		host.modelChanged();
		host.showStatus(`Cleared the ${defaultTarget(flags, model)} default thinking level.`);
	} catch (error) {
		host.showError(errorMessage(error));
	}
}
