/**
 * The default MCP servers and which agent gets which: data only, in `../default_mcp_config.json`. Behavior a server needs
 * beyond its data (the browser's launch and proxy, the desktop's Cua Driver discovery) lives in TypeScript keyed by the
 * server's name (`./index.ts`).
 *
 * `servers` maps a name to an `mcp.json` entry plus the fields only a default has: `enabledEnv`, the environment flag
 * that turns it off or on; `enabledByDefault`, false for a server the user turns on with that flag or a configuration
 * entry; and `envDefaults`, launch env values added only when the user's own environment leaves that variable unset.
 * Servers register in the file's order as
 * `scope: "default"` entries, which a user or project entry of the same name replaces; a saved switch (`/harness`,
 * `/settings`) is a control-only override and wins over both.
 *
 * Which agent runs which server is the harness document's (`agents.<id>.mcp`), not this file's. A server the main
 * session delegates instead of loading carries `defaultActive: false` in its entry. The file has no other top-level
 * key: an `agents` map is refused.
 * The file is checked when this module loads: bad data throws.
 */

import { isRecord } from "@octocodeai/octocode-contracts/guards";
import { envFlag } from "@octocodeai/octocode-common/env";
import type { McpServerPreset } from "../preset.ts";
import { validateMcpServerConfig } from "../servers.ts";
import data from "../default_mcp_config.json" with { type: "json" };

/** One agent's assignment, with `tools` entries as full tool names or patterns. */
export type AgentMcp =
	| { servers: readonly string[]; tools?: undefined }
	| { tools: readonly string[]; servers?: undefined };

export interface DefaultMcpConfig {
	servers: Readonly<Record<string, Record<string, unknown>>>;
}

const isStringRecord = (value: unknown): value is Record<string, string> =>
	isRecord(value) && Object.values(value).every((entry) => typeof entry === "string");

/** The file's content, checked: a `servers` object and nothing else. Throws on bad data. */
export function parseDefaultMcpConfig(value: unknown): DefaultMcpConfig {
	if (!isRecord(value) || !isRecord(value.servers)) throw new Error("default MCP config needs a `servers` object");
	const extra = Object.keys(value).find((key) => key !== "servers");
	if (extra !== undefined) throw new Error(`default MCP config: unknown key \`${extra}\`; only \`servers\` is read`);
	const servers: Record<string, Record<string, unknown>> = {};
	for (const [name, entry] of Object.entries(value.servers)) {
		if (!isRecord(entry)) throw new Error(`default MCP server "${name}" must be an object`);
		servers[name] = entry;
	}
	return { servers };
}

const CONFIG = parseDefaultMcpConfig(data);

/**
 * One server entry as a preset: its configuration with `enabled` from its environment flag, else from its
 * `enabledByDefault` (on when unset). `defaultActive: false` marks a server the main agent does not get by default.
 */
export function serverPreset(
	name: string,
	entry: unknown,
	env: NodeJS.ProcessEnv = process.env,
	defaultActive = true,
): McpServerPreset {
	if (!isRecord(entry)) throw new Error(`default MCP server "${name}" must be an object`);
	const { enabledEnv, enabledByDefault, envDefaults, ...rest } = entry;
	const fail = (problem: string) => new Error(`default MCP server "${name}": ${problem}`);
	if (enabledEnv !== undefined && typeof enabledEnv !== "string") throw fail("enabledEnv must be a string");
	if (enabledByDefault !== undefined && typeof enabledByDefault !== "boolean")
		throw fail("enabledByDefault must be true or false");
	if (envDefaults !== undefined && !isStringRecord(envDefaults)) throw fail("envDefaults must map names to strings");
	const launchEnv = { ...unsetIn(env, envDefaults), ...(isRecord(rest.env) ? rest.env : {}) };
	const byDefault = enabledByDefault !== false;
	const gated = enabledEnv !== undefined || enabledByDefault !== undefined;
	const config = validateMcpServerConfig(name, {
		...rest,
		...(Object.keys(launchEnv).length > 0 ? { env: launchEnv } : {}),
		...(gated ? { enabled: enabledEnv ? envFlag(env, enabledEnv, byDefault) : byDefault } : {}),
		...(defaultActive ? {} : { defaultActive: false }),
	});
	if (typeof config === "string") throw fail(config);
	return { name, config };
}

/** The defaults whose variable `env` leaves unset: a value the user set reaches the server unchanged. */
function unsetIn(env: NodeJS.ProcessEnv, defaults: Record<string, string> | undefined): Record<string, string> {
	return Object.fromEntries(Object.entries(defaults ?? {}).filter(([key]) => env[key] === undefined));
}

/** The default servers' names, in the file's order. */
export const defaultServerNames = (config: DefaultMcpConfig = CONFIG): string[] => Object.keys(config.servers);

/** A default server's data as a preset, without the behavior `./index.ts` adds. Throws for a name the file lacks. */
export function defaultServerPreset(
	name: string,
	env: NodeJS.ProcessEnv = process.env,
	config: DefaultMcpConfig = CONFIG,
): McpServerPreset {
	const entry = config.servers[name];
	if (!entry) throw new Error(`no default MCP server "${name}"`);
	return serverPreset(name, entry, env);
}
