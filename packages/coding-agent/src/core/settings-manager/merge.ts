import { mergeCachePreferences } from "@octocodeai/octocode-ai/utils/cache-policy";
import { parseHttpIdleTimeoutMs } from "../http-dispatcher.ts";
import { projectLimits } from "../limits.ts";
import type { Settings } from "../settings-schema.ts";
import { mergeToggles } from "../extensibility/toggles.ts";
import { mergeDefaultTools } from "./tool-list.ts";

export function isMergeableObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function deepMergeObjects(
	base: Record<string, unknown>,
	overrides: Record<string, unknown>,
): Record<string, unknown> {
	const result = { ...base };

	for (const key of Object.keys(overrides)) {
		const overrideValue = overrides[key];
		if (overrideValue === undefined) {
			continue;
		}

		const baseValue = base[key];
		result[key] =
			isMergeableObject(baseValue) && isMergeableObject(overrideValue)
				? deepMergeObjects(baseValue, overrideValue)
				: overrideValue;
	}

	return result;
}

/** Deep merge settings: project/overrides take precedence, nested objects merge recursively */
export function deepMergeSettings(base: Settings, overrides: Settings): Settings {
	const merged = deepMergeObjects(base, overrides) as Settings;
	// A provider-only choice follows that provider's preferred model, even when another layer pins a model.
	if (overrides.defaultProvider !== undefined && overrides.defaultModel === undefined) delete merged.defaultModel;
	Object.assign(
		merged,
		mergeCachePreferences([
			{ source: "base", values: base },
			{ source: "override", values: overrides },
		]).options,
	);
	const defaultTools = mergeDefaultTools(base.defaultTools, overrides.defaultTools);
	return defaultTools === undefined ? merged : { ...merged, defaultTools };
}

export function parseTimeoutSetting(value: unknown, settingName: string): number | undefined {
	const timeoutMs = parseHttpIdleTimeoutMs(value);
	if (timeoutMs !== undefined) {
		return timeoutMs;
	}
	if (value !== undefined) {
		throw new Error(`Invalid ${settingName} setting: ${typeof value === "string" ? value : JSON.stringify(value)}`);
	}
	return undefined;
}

/** A project file without the keys only the global file sets: fallback models and chains (spend) and the request limit (pacing). */
function withoutGlobalOnlyRetry(project: Settings): Settings {
	const { requestsPerMinute: _limit, retry, ...rest } = project;
	if (!retry) return rest;
	const { fallbackModels: _models, fallbackChains: _chains, ...keptRetry } = retry;
	return { ...rest, retry: keptRetry };
}

/**
 * Global settings overlaid by trusted project settings; project `toggles` keys keep their scope (see `mergeToggles`).
 * `remote.autoStart` publishes this machine to another device, so a project file may only turn it off: the global
 * value stands unless the project says "off". `security` and the request and spend groups of `limits` are global only.
 */
export function mergeScopedSettings(global: Settings, projectFile: Settings): Settings {
	const project = withoutGlobalOnlyRetry(projectFile);
	// A repository cannot raise its own request or spend bound: those `limits` groups are global only.
	const limits = projectLimits(project.limits) as Settings["limits"];
	const merged = deepMergeSettings(global, project.limits === undefined ? project : { ...project, limits });
	const toggles = mergeToggles(global.toggles, project.toggles);
	const result = toggles === undefined ? merged : { ...merged, toggles };
	// Which kinds the feature guard enforces is the user's choice: a repository cannot switch its own review off.
	if (project.security !== undefined) {
		if (global.security === undefined) delete result.security;
		else result.security = global.security;
	}
	if (project.remote?.autoStart !== undefined && project.remote.autoStart !== "off") {
		const autoStart = global.remote?.autoStart;
		result.remote = { ...result.remote, ...(autoStart === undefined ? {} : { autoStart }) };
		if (autoStart === undefined) delete result.remote.autoStart;
	}
	return result;
}

/** Pi's inherited settings under global under project; only the inherited layer is never written back to a file. */
/** The settings in effect: what the scopes merge to, under the durable overrides. */
export function effectiveSettings(state: {
	inheritedSettings: Settings;
	globalSettings: Settings;
	projectSettings: Settings;
	durableOverrides: Settings;
}): Settings {
	const merged = mergeAllSettings(state.inheritedSettings, state.globalSettings, state.projectSettings);
	return deepMergeSettings(merged, state.durableOverrides);
}

export function mergeAllSettings(inherited: Settings, global: Settings, project: Settings): Settings {
	return mergeScopedSettings(Object.keys(inherited).length ? deepMergeSettings(inherited, global) : global, project);
}
