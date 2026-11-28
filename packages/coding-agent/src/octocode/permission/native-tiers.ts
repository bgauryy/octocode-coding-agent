/** The settings the native exposure rules read, and the tier snapshot of the process's role group (`usageTiers`). */

import path from "node:path";
import { envFlag, MCP_RECENT_TOOLS_ENV, SUBAGENT_ENV } from "@octocodeai/octocode-common/env";
import { recentlyUsed } from "@octocodeai/octocode-common/recent-use";
import { USAGE_FILE_NAME, usageGroupOf, usageTiers, type UsageTiers } from "@octocodeai/octocode-common/usage-counts";
import { usageTierOptions } from "../../../../mcp/src/api.ts";
import { getAgentDir, VERSION } from "../../config.ts";
import { SETTINGS_DEFAULTS } from "../../core/settings-defaults.ts";

export type ExposureSettings =
	| {
			mcpExposure?: unknown;
			nativeToolExposure?: unknown;
			mcpPromotedBytes?: unknown;
			toolDemoteMaxRate?: unknown;
			toolFullMinRate?: unknown;
	  }
	| undefined;

/** The folder-wide record of the tools called, read by `recent` and written by every native call. */
export const useFile = (): string => path.join(getAgentDir(), "tool-use.json");

export const exposureSetting = (settings: ExposureSettings): unknown =>
	settings?.mcpExposure ?? SETTINGS_DEFAULTS.mcpExposure;

/** The tiers the counts of the process's role group decide, saved once per UTC day. */
export const nativeTiers = (env: NodeJS.ProcessEnv, settings: ExposureSettings): UsageTiers =>
	usageTiers(
		path.join(getAgentDir(), USAGE_FILE_NAME),
		usageGroupOf(env),
		Date.now(),
		usageTierOptions(settings, VERSION),
	);

/**
 * The in-use set as a subagent's coordinator fixed it, else under `usage` the promotion snapshot, else this working
 * directory's record.
 */
export function recentTools(env: NodeJS.ProcessEnv, settings: ExposureSettings): ReadonlySet<string> {
	if (envFlag(env, SUBAGENT_ENV) && env[MCP_RECENT_TOOLS_ENV] !== undefined) {
		try {
			const value: unknown = JSON.parse(env[MCP_RECENT_TOOLS_ENV] ?? "");
			if (Array.isArray(value)) return new Set(value.filter((name): name is string => typeof name === "string"));
		} catch {
			// An unreadable handoff reads as the record below.
		}
	}
	if (exposureSetting(settings) === "usage") return nativeTiers(env, settings).promoted;
	return recentlyUsed(useFile(), process.cwd());
}
