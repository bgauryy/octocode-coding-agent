import type { AgentToolResult } from "@octocodeai/octocode-agent-core";
import { type AssistantMessage, getSystemMessageText, type SystemMessage } from "@octocodeai/octocode-ai";
import type {
	HostNormalizedMessage,
	HostToolDeclaration,
	HostToolResult,
	HostUsage,
} from "@octocodeai/octocode-contracts/host-ports";

/** A tool declaration of a start request: what the model sees, and who runs the tool. Every tool of a hosted run is `host`. */
export interface RunToolDeclaration extends HostToolDeclaration {
	runner: "host";
}

const count = (value: unknown): number =>
	typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;

/** The tool's result as the port carries it; `details` and structured content are made plain JSON. */
export function toHostToolResult(result: AgentToolResult<unknown>, isError: boolean): HostToolResult {
	const usage = result.usage;
	const hostUsage: HostUsage | undefined = usage
		? {
				...usage,
				input: count(usage.input),
				output: count(usage.output),
				cacheRead: count(usage.cacheRead),
				cacheWrite: count(usage.cacheWrite),
				totalTokens: count((usage as { totalTokens?: number }).totalTokens ?? usage.input + usage.output),
			}
		: undefined;
	return {
		content: plain(result.content ?? []),
		...(result.details === undefined ? {} : { details: plain(result.details) }),
		...(result.structuredContent === undefined ? {} : { structuredContent: plain(result.structuredContent) }),
		isError: isError || result.isError === true,
		...(result.terminate === undefined ? {} : { terminate: result.terminate }),
		...(hostUsage ? { usage: plain(hostUsage) } : {}),
		...(result.progress === undefined ? {} : { progress: plain(result.progress) }),
	};
}

/** What crosses the port is JSON: functions, symbols and undefined fields are dropped as a wire would drop them. */
function plain<T>(value: T): T {
	return JSON.parse(JSON.stringify(value)) as T;
}

/** The part of a final assistant message the runtime decides on. */
export function normalizeAssistant(message: AssistantMessage): HostNormalizedMessage {
	const usage = message.usage;
	const total = (usage as { totalTokens?: number }).totalTokens;
	const cost = usage.cost?.total;
	return {
		text: message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(""),
		toolCalls: message.content.flatMap((block) =>
			block.type === "toolCall" ? [{ id: block.id, name: block.name, arguments: plain(block.arguments) }] : [],
		),
		stopReason: message.stopReason,
		usage: {
			input: count(usage.input),
			output: count(usage.output),
			cacheRead: count(usage.cacheRead),
			cacheWrite: count(usage.cacheWrite),
			totalTokens: count(total ?? usage.input + usage.output + usage.cacheRead + usage.cacheWrite),
			...(typeof cost === "number" && cost >= 0 ? { cost } : {}),
		},
		...(message.errorKind ? { errorKind: message.errorKind } : {}),
		...(message.errorMessage ? { errorMessage: message.errorMessage } : {}),
		...(message.retryAfterMs === undefined ? {} : { retryAfterMs: count(message.retryAfterMs) }),
	};
}

/** The declarations of a leading system message, as a start request names them. */
export function declarationsOf(
	system: SystemMessage | undefined,
	readOnly: (name: string) => boolean | undefined,
): RunToolDeclaration[] {
	return (system?.toolsAdded ?? []).map((tool) => {
		const hint = readOnly(tool.name);
		return {
			name: tool.name,
			description: tool.description,
			parameters: plain(tool.parameters),
			...(hint === undefined ? {} : { readOnlyHint: hint }),
			runner: "host" as const,
		};
	});
}

export const promptOf = (system: SystemMessage | undefined): string => (system ? getSystemMessageText(system) : "");
