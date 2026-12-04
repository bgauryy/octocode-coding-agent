import type { AgentTool, ToolConcurrency } from "../types.ts";

/**
 * A call's batch concurrency. `concurrency` decides when set (a resolver that throws makes the call exclusive, the
 * ordering that cannot race); else `executionMode: "sequential"` is exclusive and anything else shared.
 */
export function resolveToolConcurrency(tool: AgentTool<any> | undefined, args: unknown): ToolConcurrency {
	const mode = tool?.concurrency;
	if (mode === undefined) return tool?.executionMode === "sequential" ? "exclusive" : "shared";
	if (typeof mode !== "function") return mode;
	try {
		return mode(args as Record<string, unknown>);
	} catch {
		return "exclusive";
	}
}
