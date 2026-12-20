/**
 * Configuration commands open their Local Web settings section (`/web settings <section>`) when this session's native
 * `/web` serves settings pages; otherwise, or with `--cli`, they keep their terminal page.
 */

import { errorMessage } from "@octocodeai/octocode-contracts/guards";
import type { Bridge } from "../bridge.ts";

/** The Local Web settings sections the terminal commands open. */
export type WebSection = "providers" | "settings" | "routes";

/** The native `/web` command, when it opens settings sections (its usage names `settings`). */
function webSettingsCommand(bridge: Bridge) {
	const command = bridge.session.featureHost
		.getRegisteredCommands()
		.find((entry) => entry.name === "web" && entry.sourceInfo.owner === "native");
	const serves = command?.argumentWords?.includes("settings") || /\bsettings\b/.test(command?.argumentHint ?? "");
	return serves ? command : undefined;
}

/** Words without `--cli`, and whether it was typed. */
export function splitCliFlag(args: string): { cli: boolean; rest: string } {
	const words = args.trim().split(/\s+/).filter(Boolean);
	return { cli: words.includes("--cli"), rest: words.filter((word) => word !== "--cli").join(" ") };
}

/** Opens `section` in the Local Web; false (after a warning when it failed) so the caller runs its terminal page. */
export async function openWebSection(
	bridge: Bridge,
	section: WebSection,
	instead = "opening the terminal page",
): Promise<boolean> {
	const command = webSettingsCommand(bridge);
	if (!command) return false;
	try {
		await command.handler(`settings ${section}`, bridge.session.featureHost.createCommandContext());
		return true;
	} catch (error) {
		bridge.notice(`Could not open the web settings (${errorMessage(error)}); ${instead}.`, "warning");
		return false;
	}
}

/** Whether `/web settings` is available here, so a row can answer at once instead of after the page opens. */
export const webSettingsAvailable = (bridge: Bridge): boolean => webSettingsCommand(bridge) !== undefined;
