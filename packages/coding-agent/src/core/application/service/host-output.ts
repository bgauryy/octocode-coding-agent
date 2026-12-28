import { visibleToolResult } from "../../visible-tool-result.ts";
import { DISPLAY_OUTPUT_MAX_BYTES, readOutputFile } from "../../../utils/output-files.ts";
import type { ApplicationAssetPayload } from "@octocodeai/octocode-contracts";
import { completeShellOutput } from "../normalize.ts";

/**
 * The files of this process's shell output are the host's to read (`readOutputFile`: a path from a transcript grants
 * no authority). Before a user command's message goes to the projection, the host adds what it may read: the complete
 * output, or for a long spill the text shown by its ends and the file the whole is read from.
 */
function withOutput(message: Record<string, unknown>): Record<string, unknown> {
	// A finished command's output file no longer changes: the same message object reads it once.
	const settled = message.exitCode !== undefined || message.cancelled === true;
	const cached = settled ? enriched.get(message) : undefined;
	if (cached) return cached;
	const result = readOutput(message);
	if (settled && typeof message.fullOutputPath === "string") enriched.set(message, result);
	return result;
}

const enriched = new WeakMap<object, Record<string, unknown>>();

function readOutput(message: Record<string, unknown>): Record<string, unknown> {
	const output = completeShellOutput(message);
	if (!output) return message;
	if (!output.file) return { ...message, fullOutput: output.text };
	return { ...message, fullOutputText: output.text, fullOutputFile: output.file };
}

function replacer(this: { type?: unknown }, key: string, value: unknown): unknown {
	if (
		value &&
		typeof value === "object" &&
		"content" in value &&
		((key === "result" && this.type === "tool_execution_end") ||
			(key === "partialResult" && this.type === "tool_execution_update") ||
			("role" in value && value.role === "toolResult"))
	)
		return visibleToolResult(value);
	return value && typeof value === "object" && (value as { role?: unknown }).role === "bashExecution"
		? withOutput(value as Record<string, unknown>)
		: value;
}

/** The JSON of a message, a list of messages or an event the projection takes, with the host's shell output added. */
export function projectionJson(value: unknown): string {
	return JSON.stringify(value, replacer);
}

/** The payload of a host file asset the projection reported: its text, read here. */
export function readHostFile(reported: { asset: ApplicationAssetPayload["asset"]; hostFile: string }) {
	const text = readOutputFile(reported.hostFile, DISPLAY_OUTPUT_MAX_BYTES)?.replace(/\r/g, "");
	return text === undefined
		? undefined
		: ({ asset: { ...reported.asset }, encoding: "utf8", data: text } satisfies ApplicationAssetPayload);
}
