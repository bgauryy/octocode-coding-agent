/**
 * The client's theme (`crates/octocode-tui/WIRE.md` §4.2 `host.meta.theme`): the theme setting resolved for the
 * terminal's appearance and colour mode, every token as `#rrggbb`, and what a hex value cannot say on its own: the
 * tokens drawn faint (`dim`, the generated `system` theme's), the tokens that follow the terminal's own colours
 * (`defaults`, a theme value of `""`) and the tokens that are palette indices (`indexed`). The settings' terminal overrides (true colour, hyperlinks, images) apply first, so the colour mode is the one
 * the settings ask for. The client resolves nothing itself: it only swaps the `defaults` tokens for the colours its
 * terminal reports.
 */

import type { TerminalColors as ReportedColors, TerminalHostMeta } from "@octocodeai/octocode-contracts";
import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import { colorToHex, colorToRgb, parseColor } from "@octocodeai/octocode-common/terminal-colors";
import { getTerminalColorMode, setCapabilityOverrides } from "@octocodeai/octocode-tui";
import type { AgentSession } from "../../core/agent-session.ts";
import type { SettingsManager } from "../../core/settings-manager.ts";
import { generateSystemThemeColors, SYSTEM_THEME_NAME } from "../../theme/system-theme.ts";
import { getResolvedThemeColors, setTheme as applyTheme } from "../../theme/theme.ts";
import { resolveThemeColors, withThemeTokenFallbacks } from "../../theme/theme-class.ts";
import { getThemeByName, loadThemeJson, registeredThemes, setRegisteredThemes } from "../../theme/theme-loader.ts";
import {
	detectColorFgBgTheme,
	getTerminalColors,
	resolveThemeSetting,
	setTerminalColors,
} from "../../theme/theme-terminal.ts";

type TerminalAppearance = "dark" | "light" | "unknown";
export type ClientTheme = TerminalHostMeta["theme"];
type Appearance = "dark" | "light";

/** The terminal capability overrides from the settings, applied again whenever the settings may have changed. */
export function applyCapabilityOverrides(settings: SettingsManager): void {
	setCapabilityOverrides(settings.getTerminalCapabilityOverrides());
}

/**
 * The terminal's colours as the client read them (`hello.terminal.colors`, `terminal.appearance.colors`): the system
 * theme is generated from them; a part not reported keeps its last value.
 */
function applyReportedTerminalColors(reported: ReportedColors | undefined): void {
	if (!reported) return;
	const previous = getTerminalColors();
	const rgb = (hex: string) => colorToRgb(parseColor(hex));
	const foreground = reported.foreground ? rgb(reported.foreground) : previous.foreground;
	const background = reported.background ? rgb(reported.background) : previous.background;
	const palette = reported.palette ? reported.palette.map(rgb) : previous.palette;
	setTerminalColors({
		...(foreground ? { foreground } : {}),
		...(background ? { background } : {}),
		...(palette ? { palette } : {}),
	});
}

/** The terminal's appearance as the client reported it, else its `COLORFGBG` reading; undefined when neither says. */
function knownAppearance(reported: TerminalAppearance): Appearance | undefined {
	return reported === "unknown" ? detectColorFgBgTheme() : reported;
}

interface RawTheme {
	/** Each token's theme value before it became a colour: hex, a palette index, or `""` for the terminal's own. */
	values: Record<string, string | number>;
	/** Tokens drawn faint. */
	dim: readonly string[];
	appearance: Appearance | undefined;
}

/** The theme's own values; undefined for a theme registered without its file, which only has resolved colours. */
function rawTheme(name: string, terminal: Appearance): RawTheme | undefined {
	if (name === SYSTEM_THEME_NAME) {
		// From the colours the client reported (`applyReportedTerminalColors`); from the appearance alone until it has,
		// before the terminal answers its colour query.
		const generated = generateSystemThemeColors({ ...getTerminalColors(), saturation: 1, appearanceHint: terminal });
		return { values: generated.colors, dim: generated.dim, appearance: generated.appearance };
	}
	if (registeredThemes.has(name) && !registeredThemes.get(name)?.sourcePath) return undefined;
	const json = loadThemeJson(name);
	return {
		values: withThemeTokenFallbacks(resolveThemeColors(json.colors, json.vars)),
		dim: [],
		appearance: json.appearance ?? getThemeByName(name)?.appearance,
	};
}

/** `name` for the client: its appearance, colours, faint tokens and terminal-default tokens. */
function themeParts(
	name: string,
	terminal: Appearance,
): Pick<ClientTheme, "name" | "appearance" | "colors" | "dim" | "defaults" | "indexed"> {
	const colors = getResolvedThemeColors(name);
	const raw = rawTheme(name, terminal);
	if (!raw) return { name, appearance: getThemeByName(name)?.appearance ?? terminal, colors };
	const defaults = Object.keys(colors).filter((token) => raw.values[token] === "");
	// A faint token's resolved colour is already mixed toward the background; the client makes it faint itself.
	// A palette index goes as the index it is: the terminal's palette picks its colour, which hex would fix.
	const indexed: Record<string, number> = {};
	for (const token of Object.keys(colors)) {
		const value = raw.values[token];
		if (typeof value === "number") indexed[token] = value;
	}
	const dim = raw.dim.filter((token) => token in colors);
	if ("dim" in colors && !dim.includes("dim") && (getTerminalColorMode() === "none" || raw.values.dim === "")) {
		dim.push("dim");
	}
	for (const token of dim) {
		const value = raw.values[token];
		if (value !== undefined && value !== "") colors[token] = colorToHex(parseColor(value));
	}
	return {
		name,
		appearance: raw.appearance ?? terminal,
		colors,
		...(dim.length > 0 ? { dim } : {}),
		...(defaults.length > 0 ? { defaults } : {}),
		...(Object.keys(indexed).length > 0 ? { indexed } : {}),
	};
}

/**
 * The theme name `preview` (a picker's, not saved) or the setting names for the terminal's appearance and colour mode;
 * a setting that names no theme is the system theme (`InteractiveThemeController`).
 */
function namedTheme(settings: SettingsManager, reported: TerminalAppearance, preview: string | undefined) {
	applyCapabilityOverrides(settings);
	const known = knownAppearance(reported);
	const terminal = known ?? "dark";
	const name =
		preview ?? resolveThemeSetting(settings.getThemeSetting(), terminal, getTerminalColorMode()) ?? SYSTEM_THEME_NAME;
	return { name, terminal, terminalPart: known ? { terminal: { appearance: known } } : {} };
}

/**
 * The theme for the client: the one `namedTheme` names. A theme that does not load (a name from another machine's
 * settings, a broken file) falls back to the system theme, and `failure` says why in the
 * UI's words (`applyThemeName`).
 */
function resolveClientTheme(
	settings: SettingsManager,
	reported: TerminalAppearance,
	preview?: string,
): { theme: ClientTheme; failure?: string } {
	const { name, terminal, terminalPart } = namedTheme(settings, reported, preview);
	try {
		return { theme: { ...themeParts(name, terminal), ...terminalPart } };
	} catch (error) {
		// Loading the named theme is all this covers. The theme loader reports a missing file, broken JSON, an unknown
		// token or variable as plain `Error`s with no class or code to tell them from anything else it could throw.
		return {
			theme: { ...themeParts(SYSTEM_THEME_NAME, terminal), ...terminalPart },
			failure: `Failed to load theme "${name}": ${errorMessage(error)}\nFell back to the system theme.`,
		};
	}
}

/**
 * The session's themes (packages, features) by name: the
 * theme setting may name one of them.
 */
export function registerSessionThemes(session: AgentSession): void {
	setRegisteredThemes(session.resourceLoader.getThemes().themes);
}

/**
 * The client's side of the theme: the terminal's appearance and colours, a theme shown without saving it, and failures
 * said once.
 */
export class ClientThemeState {
	appearance: TerminalAppearance;
	/** A theme applied without saving it (a picker's preview, `SessionUI.setTheme`). */
	preview: string | undefined;
	/** The failure said last; `false` until the startup notices began, before which none is said. */
	private said: string | undefined | false = false;
	/** Why the theme resolved last is the system theme instead of the named one; undefined when the named one loaded. */
	private failure: string | undefined;

	constructor(appearance: TerminalAppearance, colors?: ReportedColors) {
		this.appearance = appearance;
		applyReportedTerminalColors(colors);
	}

	/** What the client read from the terminal again (`terminal.appearance`): its appearance, and its colours if any. */
	report(appearance: TerminalAppearance, colors?: ReportedColors): void {
		this.appearance = appearance;
		applyReportedTerminalColors(colors);
	}

	/** The theme for the client now; whether the named one loaded is kept for `failureToSay`. */
	resolve(settings: SettingsManager): ClientTheme {
		const { theme, failure } = resolveClientTheme(settings, this.appearance, this.preview);
		this.failure = failure;
		return theme;
	}

	/** Applies theme `name` in this process; saved to `settings` when given, else only previewed. Failures are returned. */
	apply(name: string, settings?: SettingsManager): { success: boolean; error?: string } {
		const result = applyTheme(name);
		if (!result.success) return result;
		settings?.setTheme(name);
		this.preview = settings ? undefined : name;
		return result;
	}

	/** From now on a theme that does not load is said. */
	beginNotices(): void {
		this.said = undefined;
	}

	/**
	 * Why the theme resolved last (`resolve`) is not the one the setting names, when that is news; undefined when it
	 * loaded or was said.
	 */
	failureToSay(): string | undefined {
		if (this.said === false) return undefined;
		const news = this.failure !== this.said ? this.failure : undefined;
		this.said = this.failure;
		return news;
	}
}
