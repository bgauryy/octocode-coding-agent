import type { ResolvedAgentSpec } from "@octocodeai/octocode-contracts/config";

const list = (names: readonly string[]): string => (names.length ? names.join(", ") : "none");

/** `main` has no model route of its own: the user picks it. */
function modelText(model: ResolvedAgentSpec["model"]): string {
	const route = model.model ?? (model.tier ? `${model.tier} tier` : "chosen by the session");
	return model.thinking ? `${route}, thinking ${model.thinking}` : route;
}

/** Whether an entry value is an agent's resolved definition (the `agent:<id>` adapter's value). */
export const isAgentSpec = (value: unknown): value is ResolvedAgentSpec =>
	typeof value === "object" && value !== null && "execution" in value && "skills" in value && "mcp" in value;

/** The one-word state of an agent: it is on unless a harness document disables it. */
export const agentState = (spec: ResolvedAgentSpec): string => (spec.enabled === false ? "off" : "on");

/** The resolved definition as `octocode configuration get agent:<id>` and `/settings get` print it. */
export function agentDefinitionLines(spec: ResolvedAgentSpec): string[] {
	const { skills, mcp } = spec;
	return [
		`runs as: ${spec.execution}${spec.readOnly ? " (read-only)" : ""}`,
		`source: ${spec.source}`,
		`model: ${modelText(spec.model)}`,
		`tools: ${spec.tools.length ? list(spec.tools.map((tool) => tool.name)) : "the session's own"}`,
		`skills: listed from ${skills.listedFrom}; preloaded: ${list(skills.preload)} (${skills.preloadFrom})`,
		...(skills.excludedCoordinatorOnly.length
			? [`skills left out (coordinator only): ${list(skills.excludedCoordinatorOnly)}`]
			: []),
		`mcp: ${list(mcp.servers)} (${mcp.serversFrom}); deferred for: ${list(mcp.deferRoles)} (${mcp.deferFrom})`,
	];
}
