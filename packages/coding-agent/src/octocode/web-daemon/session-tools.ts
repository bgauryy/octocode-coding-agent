import { clipText } from "@octocodeai/octocode-common/clip";
import type { AttachToolStates } from "@octocodeai/octocode-contracts/daemon";
import { currentMcpToolStates, currentMcpServerNames, type McpServerToolStates } from "../../../../mcp/src/api.ts";
import type { NativeToolsLive, ToolExposureOptions } from "./tool-exposure.ts";

/** What a running session declares of each tool, from the session (`session.tools`) to the daemon. */
export type LiveTools = Pick<ToolExposureOptions, "native" | "mcp"> & { mcpServerNames?: () => string[] | undefined };

const validToolName = (name: string): boolean => name.length > 0 && name.length <= 256;

const boundedMap = <V>(entries: Iterable<readonly [string, V]>): Record<string, V> =>
	Object.fromEntries([...entries].filter(([name]) => validToolName(name)).slice(0, 500));

/** This session's tool states as its attach endpoint sends them: the native tools it registered and its MCP registry's. */
export function sessionToolStates(
	native: NativeToolsLive,
	mcp: McpServerToolStates[] | undefined = currentMcpToolStates(),
	mcpServerNames: string[] | undefined = currentMcpServerNames(),
): AttachToolStates {
	return {
		native: {
			names: [...native.names]
				.filter((name) => name.length > 0)
				.slice(0, 500)
				.map((name) => clipText(name, 256)),
			deferred: boundedMap(native.declared),
			...(native.saved ? { saved: boundedMap(native.saved) } : {}),
		},
		...(mcpServerNames
			? {
					mcpServerNames: mcpServerNames
						.filter((name) => name.length > 0)
						.slice(0, 500)
						.map((name) => clipText(name, 256)),
				}
			: {}),
		...(mcp
			? {
					mcp: mcp
						.filter((server) => server.server.length > 0)
						.slice(0, 500)
						.map((server) => ({
							server: clipText(server.server, 256),
							connected: server.connected,
							saved: server.saved,
							tools: server.tools
								.filter(({ name }) => name.length > 0)
								.slice(0, 2000)
								.map(({ name, state, decidedBy, audit }) => ({
									name: clipText(name, 256),
									state,
									decidedBy,
									...(audit ? { audit } : {}),
								})),
						})),
				}
			: {}),
	};
}

/** A session's answer as `listToolExposure` reads it; a session with no MCP host uses no server. */
export function liveTools(states: AttachToolStates): LiveTools {
	const declared = new Map(Object.entries(states.native.deferred));
	return {
		native: () => ({
			names: states.native.names,
			declared,
			...(states.native.saved ? { saved: new Map(Object.entries(states.native.saved)) } : {}),
		}),
		mcp: () => states.mcp ?? [],
		mcpServerNames: () => states.mcpServerNames,
	};
}
