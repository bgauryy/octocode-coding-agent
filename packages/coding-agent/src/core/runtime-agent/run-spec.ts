import type { AgentContext, AgentLoopConfig, AgentMessage } from "@octocodeai/octocode-agent-core";
import type { RuntimeRunSpec } from "./ports.ts";

/** How a run starts: the spec the runtime is given, made from the agent's context and loop config. */
export function buildRunSpec(
	mode: RuntimeRunSpec["mode"],
	inputKind: RuntimeRunSpec["inputKind"],
	prompts: readonly AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	cwd: string = process.cwd(),
): RuntimeRunSpec {
	return {
		mode,
		inputKind,
		promptCount: prompts.length,
		toolExecution: config.toolExecution ?? "parallel",
		earlyStart: config.earlyStart !== undefined && config.toolExecution !== "sequential",
		model: { api: config.model.api, provider: config.model.provider, id: config.model.id },
		thinkingLevel: config.reasoning ?? "off",
		input: prompts,
		tools: (context.tools ?? []).map((tool) => ({
			name: tool.name,
			description: tool.description,
			parameters: tool.parameters,
		})),
		cwd,
	};
}
