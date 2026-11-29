import {
	type AgentEntry,
	type HarnessDocument,
	type HarnessScopeDocument,
	builtinHarness,
} from "../shared/harness-document.ts";
import { type HarnessLocation, type HarnessScope, harnessPath, readScope } from "./store.ts";

export interface LayerLocation extends HarnessLocation {
	projectTrusted: boolean;
}

type McpEntry = NonNullable<AgentEntry["mcp"]>;

/** `servers` and `tools` are two ways to assign MCP, so naming one in a later scope drops the other. */
function mergeMcp(held: McpEntry, later: McpEntry): McpEntry {
	const { servers, tools, ...rest } = held;
	const inherited = later.tools ? {} : later.servers ? {} : { servers, tools };
	return { ...rest, ...Object.fromEntries(Object.entries(inherited).filter(([, v]) => v !== undefined)), ...later };
}

/** `later` over `base`: sections merge by key, an agent merges by field (`skills` and `mcp` by their lists), an array is replaced whole. */
function overlay(base: HarnessDocument, later: HarnessScopeDocument): HarnessDocument {
	const agents = { ...base.agents };
	for (const [id, entry] of Object.entries(later.agents ?? {})) {
		const held = agents[id];
		// `skills` and `mcp` hold named lists: a later scope replaces the lists it names and inherits the rest.
		agents[id] = {
			...held,
			...entry,
			...(held?.skills && entry.skills ? { skills: { ...held.skills, ...entry.skills } } : {}),
			...(held?.mcp && entry.mcp ? { mcp: mergeMcp(held.mcp, entry.mcp) } : {}),
		};
	}
	return {
		version: 1,
		toolSets: { ...base.toolSets, ...later.toolSets },
		general: { ...base.general, ...later.general },
		agents,
	};
}

/** A scope's document, or nothing when it is absent, malformed (kept untouched) or untrusted. */
function layer(location: LayerLocation, scope: HarnessScope): HarnessScopeDocument | undefined {
	if (scope === "project" && !location.projectTrusted) return undefined;
	const read = readScope(harnessPath(location, scope));
	return read.problem ? undefined : read.document;
}

/**
 * The resolved document: run > workspace > global > built-in. A workspace document counts only in a trusted folder.
 * Only tool sets, defaults and agent switches are read from a document; approval and trust never are.
 */
export function effectiveHarness(location: LayerLocation, run?: HarnessScopeDocument): HarnessDocument {
	let resolved = builtinHarness();
	for (const next of [layer(location, "global"), layer(location, "project"), run])
		if (next) resolved = overlay(resolved, next);
	return resolved;
}
