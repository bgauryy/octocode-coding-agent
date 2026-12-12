import { getAgentDir } from "../config.ts";
import { providerSourceGate } from "../core/provider-sources/gate.ts";
import { SettingsManager } from "../core/settings-manager.ts";
import { isFolderTrusted } from "../octocode/trust/port.ts";

/** Read-only commands use the same saved trust decision and provider sources as startup. */
export function providerCommandContext(cwd: string) {
	const settings = SettingsManager.create(cwd, getAgentDir(), { projectTrusted: isFolderTrusted(cwd) });
	providerSourceGate.set(settings.getProviderSources());
	return { settings, project: { cwd, isTrusted: () => settings.isProjectTrusted() } };
}
