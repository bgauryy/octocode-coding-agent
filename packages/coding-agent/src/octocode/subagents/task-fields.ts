import type { Static } from "typebox";
import type { agentToolSpec } from "../native/tools/agent/spec.ts";

/** The `agent` tool's arguments as the model sends them. */
export type PublicTask = Static<ReturnType<typeof agentToolSpec>["parameters"]>;

/**
 * What a task run reads: the public arguments with the merged fields split back into the options the run plans with
 * (`context` for `fork`, `workingCopy` beside `isolate`, `mcp` for `servers`). `headless` is not a task argument: a resumed
 * child's saved browser mode fills it in.
 */
export type TaskParams = Omit<PublicTask, "fork" | "forkAt" | "isolate" | "servers"> & {
	isolate?: boolean;
	workingCopy?: boolean;
	context?: "fork";
	forkAt?: string | number;
	mcp?: string[];
	headless?: boolean;
};

/** The task arguments a run plans with. */
export function taskParams(input: PublicTask & { headless?: boolean }): TaskParams {
	const { fork, forkAt, isolate, servers, ...rest } = input;
	if (forkAt !== undefined && fork !== true) throw new Error("forkAt needs fork: true.");
	const at: unknown = forkAt;
	if (at !== undefined && typeof at !== "string" && typeof at !== "number")
		throw new Error("Invalid forkAt: pass an entry id or a user message number.");
	return {
		...rest,
		...(isolate === undefined ? {} : { isolate: true }),
		...(isolate === "copy" ? { workingCopy: true } : {}),
		...(fork === true ? { context: "fork" as const } : {}),
		...(forkAt === undefined ? {} : { forkAt: /^-?\d+$/u.test(forkAt) ? Number(forkAt) : forkAt }),
		...(servers === undefined ? {} : { mcp: servers }),
	};
}
