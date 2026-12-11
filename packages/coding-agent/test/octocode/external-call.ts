import { redactValue } from "../../src/core/session-manager/codec.ts";
import type { ExternalAgents } from "../../src/octocode/external/manager.ts";
import { externalFailure } from "../../src/octocode/external/register.ts";

/** One external call as a result: redacted details, and whether it failed (the shape `/agents external` reports from). */
export async function externalCall(
	agents: ExternalAgents,
	input: unknown,
	ctx: Parameters<ExternalAgents["call"]>[1],
	signal?: AbortSignal,
): Promise<{ details: unknown; isError: boolean; content: { type: "text"; text: string }[] }> {
	let data: unknown;
	let isError = false;
	try {
		data = await agents.call(input, ctx, signal);
	} catch (error) {
		data = externalFailure(error);
		isError = true;
	}
	const details = redactValue(data);
	return { details, isError, content: [{ type: "text", text: JSON.stringify(details) }] };
}
