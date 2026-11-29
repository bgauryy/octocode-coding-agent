import type { ResolvedAgentSpec } from "@octocodeai/octocode-contracts/config";

const list = (names: readonly string[]) => (names.length ? names.join(", ") : "none");

function modelText(model: ResolvedAgentSpec["model"]): string {
	const route = model.model ?? (model.tier ? `${model.tier} tier` : "chosen by the session");
	return model.thinking ? `${route}, thinking ${model.thinking}` : route;
}

/** An agent's effective definition as the host resolved it: the values `octocode configuration get agent:<id>` prints. Read-only. */
export function AgentDefinition({ agent }: { agent: ResolvedAgentSpec }) {
	const { skills, mcp } = agent;
	return (
		<fieldset className="callout" aria-label={`Definition of ${agent.id}`}>
			<dl className="config-methods">
				<dt>Runs as</dt>
				<dd>
					{agent.execution}
					{agent.readOnly ? " (read-only)" : ""}
				</dd>
				<dt>Source</dt>
				<dd>{agent.source}</dd>
				<dt>Model</dt>
				<dd>{modelText(agent.model)}</dd>
				<dt>Tools</dt>
				<dd>
					{agent.tools.length === 0
						? "the session's own"
						: agent.tools.map((tool, index) => (
								<span key={tool.name} title={`from ${tool.provenance.join(", ")}`}>
									{index > 0 ? ", " : ""}
									{tool.name} ({tool.provenance.join(", ")})
								</span>
							))}
				</dd>
				<dt>Skills</dt>
				<dd>
					listed from {skills.listedFrom}; preloaded: {list(skills.preload)} ({skills.preloadFrom})
					{skills.excludedCoordinatorOnly.length > 0 &&
						`; left out (coordinator only): ${list(skills.excludedCoordinatorOnly)}`}
				</dd>
				<dt>MCP</dt>
				<dd>
					{list(mcp.servers)} ({mcp.serversFrom}); deferred for: {list(mcp.deferRoles)} ({mcp.deferFrom})
				</dd>
			</dl>
		</fieldset>
	);
}
