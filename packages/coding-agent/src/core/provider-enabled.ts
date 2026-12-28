import type { ModelRuntime } from "./model-runtime.ts";
import type { SettingsManager } from "./settings-manager.ts";

interface ProviderSwitch {
	settingsManager: Pick<SettingsManager, "getDisabledProviders" | "setDisabledProviders">;
	modelRuntime: Pick<ModelRuntime, "setDisabledProviders">;
}

/** Turns a provider on or off in the saved settings and the live runtime. Saved credentials are never touched. */
export function setProviderEnabled(
	{ settingsManager, modelRuntime }: ProviderSwitch,
	providerId: string,
	enabled: boolean,
): void {
	const others = settingsManager.getDisabledProviders().filter((id) => id !== providerId);
	const disabled = enabled ? others : [...others, providerId];
	settingsManager.setDisabledProviders(disabled);
	modelRuntime.setDisabledProviders(disabled);
}
