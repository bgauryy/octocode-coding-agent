/**
 * What `octocode configuration` asks of the terminal client before any session exists: the settings list and the theme
 * picker over it (`settings.list`, `settings.set`, `themes.list`, `theme.set`, `crates/octocode-tui/WIRE.md` §3.10).
 * The rows and the writes are the session's own (`settings.ts`), over the catalog the command built.
 */

import type { TerminalClientFrame, TerminalResponseData } from "@octocodeai/octocode-contracts";
import type { ConfigCatalog } from "../../configuration/index.ts";
import type { SettingsManager } from "../../core/settings-manager.ts";
import { checkTheme, listCatalogSettings, listThemesOf, setCatalogSetting } from "./settings.ts";
import type { ClientThemeState } from "./theme.ts";

/** The catalog the screen lists and writes. */
export interface ConfigurationPort {
	catalog: ConfigCatalog;
	defaultScope?: "global" | "project";
}

const CONFIGURATION_REQUESTS = ["settings.list", "settings.set", "themes.list", "theme.set"] as const;

export type ConfigurationRequest = Extract<TerminalClientFrame, { type: (typeof CONFIGURATION_REQUESTS)[number] }>;

export const isConfigurationRequest = (frame: TerminalClientFrame): frame is ConfigurationRequest =>
	(CONFIGURATION_REQUESTS as readonly string[]).includes(frame.type);

interface ConfigurationContext {
	port: ConfigurationPort;
	settings: SettingsManager;
	themeState: ClientThemeState;
	/** A setting or the theme moved: the client gets a new `host.meta`. */
	changed(): void;
}

/** Answers one of the configuration requests; a refusal throws with the owner's reason. */
export async function serveConfiguration(
	frame: ConfigurationRequest,
	{ port, settings, themeState, changed }: ConfigurationContext,
): Promise<TerminalResponseData<ConfigurationRequest["type"]>> {
	switch (frame.type) {
		case "settings.list":
			return listCatalogSettings(port.catalog, frame.scope ?? port.defaultScope);
		case "settings.set":
			await setCatalogSetting(port.catalog, frame.key, frame.value, frame.scope ?? port.defaultScope);
			changed();
			return {};
		case "themes.list":
			return listThemesOf(settings);
		case "theme.set": {
			checkTheme(frame.name, frame.auto);
			const save = frame.preview !== true;
			const result = themeState.apply(frame.name, save ? settings : undefined);
			if (!result.success) throw new Error(result.error ?? `Theme ${frame.name} could not be applied`);
			if (frame.auto && save) settings.setTheme(`${frame.auto.lightTheme}/${frame.auto.darkTheme}`);
			changed();
			return {};
		}
	}
}
