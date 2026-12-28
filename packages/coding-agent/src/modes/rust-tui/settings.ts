/**
 * `settings.list`, `settings.set`, `themes.list` and `theme.set` (`crates/octocode-tui/WIRE.md` §5): the configuration
 * catalog the `/settings` selector lists (`createConfiguration`, every switchable entry with its id, kind and
 * values), and the themes. A write goes through the catalog's owner; the client then gets one `host.meta`, which carries the
 * settings and the theme.
 */

import type { TerminalResponseData } from "@octocodeai/octocode-contracts";
import { getMcpSessionStatus, getMcpSwitch, requestMcpReload } from "../../../../mcp/src/api.ts";
import { getAgentDir } from "../../config.ts";
import {
	type ConfigCatalog,
	type ConfigEntry,
	type ConfigScope,
	createConfiguration,
} from "../../configuration/index.ts";
import type { SettingsManager } from "../../core/settings-manager.ts";
import { findLeaf } from "../../configuration/settings-leaves.ts";
import { getAvailableThemesWithPaths, getThemeByName } from "../../theme/theme-loader.ts";
import { parseAutoThemeSetting } from "../../theme/theme-terminal.ts";
import { isLiveSetting } from "./live-setting-keys.ts";
import type { Bridge } from "./bridge.ts";

type Catalog = TerminalResponseData<"settings.list">;
type SettingRow = Catalog["settings"][number];

/** The catalog bound to the session: its settings manager, its MCP switch, and the client as the live display. */
export function sessionCatalog(bridge: Bridge): ConfigCatalog {
	const { session } = bridge;
	const events = session.resourceLoader.getEventBus?.();
	const mcpSwitch = events ? getMcpSwitch(events) : undefined;
	return createConfiguration({
		cwd: session.sessionManager.getCwd(),
		agentDir: getAgentDir(),
		settings: session.settingsManager,
		projectTrusted: session.settingsManager.isProjectTrusted(),
		live: {
			...(mcpSwitch ? { mcpSwitch } : {}),
			...(events ? { mcpReload: () => requestMcpReload(events), mcpStatus: () => getMcpSessionStatus(events) } : {}),
			// What applies at once elsewhere, the client applies from the next `host.meta`.
			applySetting: (key) => {
				if (!isLiveSetting(key)) return false;
				bridge.settingsChanged();
				return true;
			},
			appliesLive: isLiveSetting,
			toolNames: () => session.getAllTools().map((tool) => tool.name),
		},
	});
}

const isScalar = (value: unknown): value is boolean | number | string =>
	typeof value === "boolean" || typeof value === "number" || typeof value === "string";

/** The bounds of a `number` or `string` setting's schema, which the client's input checks before it saves. */
function bounds(key: string, kind: SettingRow["kind"]): Partial<SettingRow> {
	const schema = findLeaf(key)?.schema as Record<string, unknown> | undefined;
	if (!schema) return {};
	if (kind === "number")
		return {
			...(typeof schema.minimum === "number" ? { minimum: schema.minimum } : {}),
			...(typeof schema.maximum === "number" ? { maximum: schema.maximum } : {}),
			...(schema.type === "integer" ? { integer: true } : {}),
		};
	if (kind === "string" && typeof schema.maxLength === "number" && Number.isInteger(schema.maxLength))
		return { maxLength: schema.maxLength };
	return {};
}

/**
 * One catalog entry as a settings row. A structured value (`json`) is its JSON text
 * (`(unset)` when no file sets it); the client draws it read-only and names `/settings set` to change it.
 */
function settingRow(entry: ConfigEntry, scope: ConfigScope): SettingRow | undefined {
	// A project cannot enable model requests on the user's behalf.
	if (entry.id === "terminal.nextSteps" && scope === "project") return undefined;
	const { valueType } = entry;
	// A scope shows what its own file holds, and the merged value where it holds nothing.
	const value = scope in entry.scopes ? entry.scopes[scope] : entry.value;
	const section = entry.kind === "setting" ? entry.id.split(".", 1)[0] : entry.kind;
	const row = {
		key: entry.id,
		label: entry.id === "terminal.nextSteps" ? `Auto suggestions  ${entry.id}` : entry.label,
		description: entry.description ?? "",
		...(section && section !== entry.id ? { section } : {}),
	};
	if (valueType.type === "json")
		return { ...row, kind: "json", value: value === undefined ? "(unset)" : JSON.stringify(value) };
	if (!isScalar(value) && value !== undefined) return undefined;
	const kind = valueType.type === "toggle" ? "boolean" : valueType.type;
	return {
		...row,
		kind,
		// A setting no file sets has no value: the client shows it unset and clears it with an empty input.
		value: value ?? (kind === "boolean" ? false : null),
		...bounds(entry.id, kind),
		...(valueType.type === "enum" ? { values: [...valueType.values] } : {}),
	};
}

/** The rows of `catalog` as `scope` (the user's settings by default) holds them. */
export async function listCatalogSettings(catalog: ConfigCatalog, scope: ConfigScope = "global"): Promise<Catalog> {
	const entries = await catalog.list();
	return { settings: entries.flatMap((entry) => settingRow(entry, scope) ?? []) };
}

/** The rows as `scope` (the user's settings by default) holds them in the session's catalog. */
export function listSettings(bridge: Bridge, scope: ConfigScope = "global"): Promise<Catalog> {
	return listCatalogSettings(sessionCatalog(bridge), scope);
}

/** Writes one entry of `catalog` at `scope` (the user's settings by default); a refusal fails with the owner's reason. */
export async function setCatalogSetting(
	catalog: ConfigCatalog,
	key: string,
	value: unknown,
	scope: ConfigScope = "global",
): Promise<void> {
	const entry = await catalog.get(key);
	if (!entry) throw new Error(`Unknown setting: ${key}`);
	const result = await catalog.apply(
		value === null
			? { verb: "unset", id: key, scope }
			: entry.valueType.type === "toggle"
				? { verb: value === true ? "enable" : "disable", id: key, scope }
				: { verb: "set", id: key, value, scope },
	);
	if (result.status === "refused") throw new Error(result.reason);
	await catalog.settle([result]);
}

/** Writes one entry at `scope` (the user's settings by default); a refusal fails the request with the owner's reason. */
export async function setSetting(
	bridge: Bridge,
	key: string,
	value: unknown,
	scope: ConfigScope = "global",
): Promise<Record<string, never>> {
	await setCatalogSetting(sessionCatalog(bridge), key, value, scope);
	bridge.settingsChanged();
	return {};
}

/** The themes the picker lists, each with its appearance, and the light/dark pair the setting names. */
export function listThemes(bridge: Bridge): TerminalResponseData<"themes.list"> {
	return listThemesOf(bridge.session.settingsManager);
}

/** The themes the picker lists for `settings`. */
export function listThemesOf(settings: SettingsManager): TerminalResponseData<"themes.list"> {
	const auto = parseAutoThemeSetting(settings.getThemeSetting());
	return {
		current: settings.getTheme() ?? settings.getThemeSetting(),
		...(auto ? { auto } : {}),
		themes: getAvailableThemesWithPaths().map((info) => {
			// A theme that does not load is still listed; choosing it reports why.
			const appearance = getThemeByName(info.name)?.appearance;
			return { name: info.name, ...(info.path ? { path: info.path } : {}), ...(appearance ? { appearance } : {}) };
		}),
	};
}

/** Refuses a theme `themes.list` does not offer, and a name that is not half of the automatic pair. */
export function checkTheme(name: string, auto?: { lightTheme: string; darkTheme: string }): void {
	const available = getAvailableThemesWithPaths();
	for (const theme of auto ? [name, auto.lightTheme, auto.darkTheme] : [name])
		if (!available.some((info) => info.name === theme)) throw new Error(`Unknown theme: ${theme}`);
	if (auto && name !== auto.lightTheme && name !== auto.darkTheme)
		throw new Error(`${name} is neither theme of the automatic pair`);
}

/**
 * `theme.set`: applies one of the themes `themes.list` offers; without `preview` it is also saved as the setting. Any
 * other name is refused before it reaches the loader, which would read `<name>.json` relative to the themes folder.
 */
export function setTheme(
	bridge: Bridge,
	name: string,
	preview: boolean,
	auto?: { lightTheme: string; darkTheme: string },
): Record<string, never> {
	checkTheme(name, auto);
	const result = bridge.setTheme(name, !preview);
	if (!result.success) throw new Error(result.error ?? `Theme ${name} could not be applied`);
	// The setting names the pair; `name` is only the half that fits the terminal's appearance now.
	if (auto && !preview) bridge.session.settingsManager.setTheme(`${auto.lightTheme}/${auto.darkTheme}`);
	return {};
}
