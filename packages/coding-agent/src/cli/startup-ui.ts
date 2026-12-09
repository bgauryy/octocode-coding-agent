import { existsSync } from "node:fs";
import { APP_NAME, CONFIG_DIR_NAME, ENV_AGENT_DIR, getSettingsPath, PACKAGE_NAME } from "../config.ts";
import { areExperimentalFeaturesEnabled } from "../core/experimental.ts";
import type { SettingsManager } from "../core/settings-manager.ts";
import { SYSTEM_THEME_NAME } from "../theme/system-theme.ts";
import { chooseOne, terminalIO, type PromptIO } from "./plain-prompt.ts";
import { onStartupScreen } from "./startup-screen.ts";

/**
 * The questions asked before a session starts: drawn by the Rust client's pre-session mode (`startup-screen.ts`), or as
 * plain terminal lines (`plain-prompt.ts`) where there is no screen to draw on or when a caller brings its own `io`.
 */

const OFFICIAL_PACKAGE_NAME = "@octocodeai/octocode-agent";
const OFFICIAL_APP_NAME = "octocode";
const OFFICIAL_CONFIG_DIR_NAME = ".octocode";

interface DistributionMetadata {
	packageName: string;
	appName: string;
	configDirName: string;
}

function isOfficialDistribution({ packageName, appName, configDirName }: DistributionMetadata): boolean {
	return (
		packageName === OFFICIAL_PACKAGE_NAME && appName === OFFICIAL_APP_NAME && configDirName === OFFICIAL_CONFIG_DIR_NAME
	);
}

/**
 * First-time setup runs when all of these hold:
 * - this is the official Octocode distribution (not a fork/rebrand)
 * - experimental features are enabled (OCTOCODE_EXPERIMENTAL=1)
 * - the default agent directory is used (no custom agent dir override)
 * - setup was not completed before (settings.json does not exist)
 */
export function shouldRunFirstTimeSetup(settingsPath: string = getSettingsPath()): boolean {
	if (
		!isOfficialDistribution({
			packageName: PACKAGE_NAME,
			appName: APP_NAME,
			configDirName: CONFIG_DIR_NAME,
		})
	) {
		return false;
	}
	if (!areExperimentalFeaturesEnabled()) {
		return false;
	}
	if (process.env[ENV_AGENT_DIR]) {
		return false;
	}
	return !existsSync(settingsPath);
}

/** Asks one question with labelled answers; `undefined` when cancelled (Esc, or `q` and a closed terminal). Enter takes the first. */
export async function showStartupSelector<T>(
	settingsManager: SettingsManager,
	title: string,
	options: Array<{ label: string; value: T }>,
	io?: PromptIO,
): Promise<T | undefined> {
	if (io === undefined) {
		const asked = await onStartupScreen(settingsManager, process.cwd(), async (screen) => {
			const index = await screen.select(
				title,
				options.map((option) => option.label),
			);
			return index === undefined ? undefined : options[index]?.value;
		});
		if (asked) return asked.value;
	}
	return chooseOne(io ?? terminalIO, { title, rows: options });
}

const THEME_OPTIONS: Array<{ value: string; label: string }> = [
	{ value: SYSTEM_THEME_NAME, label: "System (matches your terminal colors)" },
	{ value: "dark", label: "Dark" },
	{ value: "light", label: "Light" },
];

const ANALYTICS_OPTIONS: Array<{ value: boolean; label: string }> = [
	{ value: false, label: "Don't share (default)" },
	{ value: true, label: "Share anonymous usage data (stores a random ID in settings.json)" },
];

/** First-time setup: the theme, then the analytics opt-in (`Don't share` first). Cancelling either saves nothing. */
export async function showFirstTimeSetup(settingsManager: SettingsManager, io?: PromptIO): Promise<void> {
	const answers = await setupAnswers(settingsManager, io);
	if (answers === undefined) return;
	const [theme, shareAnalytics] = answers;
	settingsManager.setTheme(theme);
	settingsManager.setEnableAnalytics(shareAnalytics);
	await settingsManager.flush();
}

/** The theme and the analytics choice, or `undefined` when either was cancelled. The theme previews as the cursor moves. */
async function setupAnswers(
	settingsManager: SettingsManager,
	io: PromptIO | undefined,
): Promise<[string, boolean] | undefined> {
	if (io === undefined) {
		const asked = await onStartupScreen(settingsManager, process.cwd(), async (screen) => {
			const theme = await screen.themeSelect({
				title: "Welcome. Pick a theme:",
				body: ["Moving the cursor previews a theme. Nothing is saved until you have answered both questions."],
				rows: THEME_OPTIONS,
			});
			if (theme === undefined) return undefined;
			const choice = await screen.select(
				"Share anonymous usage data?",
				ANALYTICS_OPTIONS.map((option) => option.label),
			);
			const analytics = choice === undefined ? undefined : ANALYTICS_OPTIONS[choice]?.value;
			return analytics === undefined ? undefined : ([theme, analytics] satisfies [string, boolean]);
		});
		if (asked) return asked.value;
	}
	const plain = io ?? terminalIO;
	const theme = await chooseOne(plain, { title: "Welcome. Pick a theme:", rows: THEME_OPTIONS });
	if (theme === undefined) return undefined;
	const shareAnalytics = await chooseOne(plain, { title: "Share anonymous usage data?", rows: ANALYTICS_OPTIONS });
	return shareAnalytics === undefined ? undefined : [theme, shareAnalytics];
}
